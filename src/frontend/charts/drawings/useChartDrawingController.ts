import type { IChartApi, ISeriesApi, SeriesType } from 'lightweight-charts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { TIMEFRAME_SECONDS } from '../../../shared/constants/index.ts';
import type { Candle, InstrumentSymbol, Timeframe } from '../../../shared/types/index.ts';
import { ManualDrawingsPrimitive } from './drawing-primitive.ts';
import { useChartDrawings } from './storage.ts';
import {
  defaultColorForTool,
  requiredPointsForTool,
  type ChartDrawing,
  type DrawingPoint,
  type DrawingToolType,
} from './types.ts';

export interface TextNoteEditorState {
  x: number;
  y: number;
  time: number;
  price: number;
  editingId: string | null;
  value: string;
}

interface UseChartDrawingControllerParams {
  containerRef: React.RefObject<HTMLDivElement | null>;
  chartRef: React.RefObject<IChartApi | null>;
  seriesRef: React.RefObject<ISeriesApi<SeriesType> | null>;
  seriesVersion: number;
  symbol: InstrumentSymbol;
  timeframe: Timeframe;
  candles: Candle[];
  precision: number;
  controlledShowDrawings?: boolean;
  onSetShowDrawings?: (visible: boolean) => void;
}

export function useChartDrawingController({
  containerRef,
  chartRef,
  seriesRef,
  seriesVersion,
  symbol,
  timeframe,
  candles,
  precision,
  controlledShowDrawings,
  onSetShowDrawings,
}: UseChartDrawingControllerParams) {
  const {
    drawings,
    canUndo,
    addDrawing,
    updateDrawing,
    replaceDrawingPointsNoHistory,
    snapshotHistoryBeforeDrag,
    deleteDrawing,
    clearAllDrawings,
    undo,
  } = useChartDrawings(symbol);

  const [activeTool, setActiveTool] = useState<DrawingToolType>('select');
  const [magnetEnabled, setMagnetEnabled] = useState(false);
  const [keepDrawingMode, setKeepDrawingMode] = useState(false);
  const [internalShowDrawings, setInternalShowDrawings] = useState(false);
  const showDrawings =
    typeof controlledShowDrawings === 'boolean' ? controlledShowDrawings : internalShowDrawings;
  const setShowDrawings = useCallback(
    (updater: boolean | ((prev: boolean) => boolean)) => {
      const next = typeof updater === 'function' ? updater(showDrawings) : updater;
      if (onSetShowDrawings) {
        onSetShowDrawings(next);
      } else {
        setInternalShowDrawings(next);
      }
    },
    [onSetShowDrawings, showDrawings]
  );
  const [selectedDrawingId, setSelectedDrawingId] = useState<string | null>(null);
  const [hoveredDrawingId, setHoveredDrawingId] = useState<string | null>(null);
  const [draftDrawing, setDraftDrawing] = useState<ChartDrawing | null>(null);
  const [textEditor, setTextEditor] = useState<TextNoteEditorState | null>(null);

  const primitiveRef = useRef<ManualDrawingsPrimitive | null>(null);
  const draftRef = useRef<ChartDrawing | null>(null);
  draftRef.current = draftDrawing;

  const dragStateRef = useRef<{
    drawingId: string;
    handleIndex: number | 'body';
    startPoint: DrawingPoint;
    initialPoints: DrawingPoint[];
    moved: boolean;
  } | null>(null);

  const brushActiveRef = useRef<{
    drawing: ChartDrawing;
    lastPx: { x: number; y: number };
  } | null>(null);

  // Latest state refs for DOM pointer listeners without re-binding chart listeners constantly
  const latestRef = useRef({
    activeTool,
    magnetEnabled,
    keepDrawingMode,
    showDrawings,
    selectedDrawingId,
    hoveredDrawingId,
    candles,
    symbol,
    timeframe,
    precision,
    drawings,
  });
  latestRef.current = {
    activeTool,
    magnetEnabled,
    keepDrawingMode,
    showDrawings,
    selectedDrawingId,
    hoveredDrawingId,
    candles,
    symbol,
    timeframe,
    precision,
    drawings,
  };

  // Clear ephemeral selection/draft when instrument changes
  useEffect(() => {
    setSelectedDrawingId(null);
    setHoveredDrawingId(null);
    setDraftDrawing(null);
    setTextEditor(null);
    dragStateRef.current = null;
    brushActiveRef.current = null;
  }, [symbol]);

  // Attach ManualDrawingsPrimitive whenever the main series is created/recreated
  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;

    const primitive = new ManualDrawingsPrimitive({
      candles: latestRef.current.candles,
      timeframe: latestRef.current.timeframe,
      precision: latestRef.current.precision,
      drawings: latestRef.current.drawings,
      draftDrawing: draftRef.current,
      selectedId: latestRef.current.selectedDrawingId,
      hoveredId: latestRef.current.hoveredDrawingId,
      showDrawings: latestRef.current.showDrawings,
    });

    series.attachPrimitive(primitive);
    primitiveRef.current = primitive;

    return () => {
      try {
        series.detachPrimitive(primitive);
      } catch {
        // Series already disposed
      }
      if (primitiveRef.current === primitive) {
        primitiveRef.current = null;
      }
    };
  }, [seriesRef, seriesVersion]);

  // Keep primitive state synchronized
  useEffect(() => {
    primitiveRef.current?.updateState({
      candles,
      timeframe,
      precision,
      drawings,
      draftDrawing,
      selectedId: selectedDrawingId,
      hoveredId: hoveredDrawingId,
      showDrawings,
    });
  }, [candles, timeframe, precision, drawings, draftDrawing, selectedDrawingId, hoveredDrawingId, showDrawings, seriesVersion]);

  // Pause chart drag-panning when an interactive drawing tool or active drag is underway
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    chart.applyOptions({
      handleScroll: {
        pressedMouseMove: activeTool === 'select',
      },
    });
  }, [chartRef, activeTool, seriesVersion]);

  // Convert canvas (x, y) pixel coordinates into exact (time, price) with optional OHLC magnet snap
  const pixelToPoint = useCallback((x: number, y: number, allowMagnet = true): DrawingPoint | null => {
    const chart = chartRef.current;
    const series = seriesRef.current;
    const { candles: curCandles, timeframe: curTf, magnetEnabled: mag } = latestRef.current;
    if (!chart || !series || curCandles.length === 0) return null;

    const rawPrice = series.coordinateToPrice(y);
    if (rawPrice === null || !Number.isFinite(rawPrice)) return null;

    const timeScale = chart.timeScale();
    const logical = timeScale.coordinateToLogical(x);
    if (logical === null || !Number.isFinite(logical)) return null;

    const intervalSec = TIMEFRAME_SECONDS[curTf] || 900;
    const firstTime = curCandles[0].time;
    const lastIdx = curCandles.length - 1;
    const lastTime = curCandles[lastIdx].time;
    const roundedIdx = Math.round(logical);

    let time: number;
    if (roundedIdx < 0) {
      time = Math.round(firstTime + roundedIdx * intervalSec);
    } else if (roundedIdx > lastIdx) {
      time = Math.round(lastTime + (roundedIdx - lastIdx) * intervalSec);
    } else {
      time = curCandles[roundedIdx].time;
    }

    let price: number = Number(rawPrice);
    if (allowMagnet && mag && roundedIdx >= 0 && roundedIdx <= lastIdx) {
      const bar = curCandles[roundedIdx];
      const candidates = [bar.open, bar.high, bar.low, bar.close];
      let bestDist = 18;
      for (const candPrice of candidates) {
        const cy = series.priceToCoordinate(candPrice);
        if (cy !== null && Math.abs(cy - y) < bestDist) {
          bestDist = Math.abs(cy - y);
          price = candPrice;
        }
      }
    }

    return { time, price };
  }, [chartRef, seriesRef]);

  const buildLongShortPoints = (p1: DrawingPoint, p2: DrawingPoint, type: 'long' | 'short'): DrawingPoint[] => {
    const minDelta = Math.max(1e-6, p1.price * 0.0025);
    let tpPrice = p2.price;
    if (type === 'long' && tpPrice <= p1.price) {
      tpPrice = p1.price + Math.max(minDelta, Math.abs(p1.price - p2.price));
    } else if (type === 'short' && tpPrice >= p1.price) {
      tpPrice = p1.price - Math.max(minDelta, Math.abs(p2.price - p1.price));
    }
    const reward = Math.max(minDelta, Math.abs(tpPrice - p1.price));
    const slPrice = type === 'long' ? p1.price - reward * 0.5 : p1.price + reward * 0.5;
    return [p1, { time: p2.time, price: tpPrice }, { time: p2.time, price: slPrice }];
  };

  // Pointer interactions on chart container
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const getLocalXY = (ev: PointerEvent | MouseEvent) => {
      const rect = el.getBoundingClientRect();
      return { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
    };

    const onPointerDown = (ev: PointerEvent) => {
      if (ev.button !== 0) return;
      const { x, y } = getLocalXY(ev);
      const { activeTool: tool, symbol: sym, timeframe: tf, drawings: curDrawings } = latestRef.current;

      // Selection & drag mode
      if (tool === 'select') {
        const hit = primitiveRef.current?.hitTestDrawing(x, y) ?? null;
        if (!hit) {
          setSelectedDrawingId(null);
          return;
        }
        setSelectedDrawingId(hit.drawingId);
        const target = curDrawings.find((d) => d.id === hit.drawingId);
        if (!target || target.locked) return;

        const pt = pixelToPoint(x, y, false);
        if (!pt) return;

        snapshotHistoryBeforeDrag();
        dragStateRef.current = {
          drawingId: target.id,
          handleIndex: hit.handleIndex,
          startPoint: pt,
          initialPoints: target.points.map((p) => ({ ...p })),
          moved: false,
        };
        chartRef.current?.applyOptions({ handleScroll: { pressedMouseMove: false } });
        ev.stopPropagation();
        return;
      }

      // Drawing mode
      const pt = pixelToPoint(x, y, true);
      if (!pt) return;

      if (tool === 'text') {
        setTextEditor({ x, y, time: pt.time, price: pt.price, editingId: null, value: '' });
        return;
      }

      if (tool === 'brush') {
        const drawing: ChartDrawing = {
          id: `draw:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`,
          symbol: sym,
          timeframe: tf,
          type: 'brush',
          points: [pt, pt],
          color: defaultColorForTool('brush'),
          lineWidth: 2,
          lineStyle: 'solid',
          fillOpacity: 0.14,
          extendRight: false,
          locked: false,
          visible: true,
          createdAt: Date.now(),
        };
        brushActiveRef.current = { drawing, lastPx: { x, y } };
        setDraftDrawing(drawing);
        return;
      }

      const needed = requiredPointsForTool(tool);
      if (needed === 1) {
        const committed: ChartDrawing = {
          id: `draw:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`,
          symbol: sym,
          timeframe: tf,
          type: tool,
          points: [pt],
          color: defaultColorForTool(tool),
          lineWidth: 2,
          lineStyle: 'solid',
          fillOpacity: 0.14,
          extendRight: false,
          locked: false,
          visible: true,
          createdAt: Date.now(),
        };
        addDrawing(committed);
        setSelectedDrawingId(committed.id);
        if (!latestRef.current.keepDrawingMode) setActiveTool('select');
        return;
      }

      const curDraft = draftRef.current;
      if (!curDraft || curDraft.type !== tool) {
        const initialPoints =
          tool === 'long' || tool === 'short' ? buildLongShortPoints(pt, pt, tool) : [pt, pt];
        const nextDraft: ChartDrawing = {
          id: `draft:${Date.now()}`,
          symbol: sym,
          timeframe: tf,
          type: tool,
          points: initialPoints,
          color: defaultColorForTool(tool),
          lineWidth: 2,
          lineStyle: 'solid',
          fillOpacity: 0.15,
          extendRight: false,
          locked: false,
          visible: true,
          createdAt: Date.now(),
        };
        setDraftDrawing(nextDraft);
        return;
      }

      // Already have draft started
      if (tool === 'channel' && curDraft.points.length < 3) {
        // Lock p2 and start adjusting p3
        setDraftDrawing({
          ...curDraft,
          points: [curDraft.points[0], pt, pt],
        });
        return;
      }

      // Commit final drawing
      const finalPoints =
        tool === 'long' || tool === 'short'
          ? buildLongShortPoints(curDraft.points[0], pt, tool)
          : tool === 'channel'
            ? [curDraft.points[0], curDraft.points[1], pt]
            : [curDraft.points[0], pt];

      const committed: ChartDrawing = {
        ...curDraft,
        id: `draw:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`,
        points: finalPoints,
      };
      setDraftDrawing(null);
      addDrawing(committed);
      setSelectedDrawingId(committed.id);
      if (!latestRef.current.keepDrawingMode) setActiveTool('select');
    };

    const onPointerMove = (ev: PointerEvent) => {
      const { x, y } = getLocalXY(ev);

      // Brush stroke capture
      if (brushActiveRef.current) {
        const { drawing, lastPx } = brushActiveRef.current;
        if (Math.hypot(x - lastPx.x, y - lastPx.y) >= 4) {
          const pt = pixelToPoint(x, y, false);
          if (pt) {
            const updated: ChartDrawing = {
              ...drawing,
              points: [...drawing.points, pt],
            };
            brushActiveRef.current = { drawing: updated, lastPx: { x, y } };
            setDraftDrawing(updated);
          }
        }
        return;
      }

      // Active handle or body drag
      if (dragStateRef.current) {
        const drag = dragStateRef.current;
        const pt = pixelToPoint(x, y, drag.handleIndex !== 'body');
        if (!pt) return;
        drag.moved = true;

        if (drag.handleIndex === 'body') {
          const dt = pt.time - drag.startPoint.time;
          const dp = pt.price - drag.startPoint.price;
          const nextPts = drag.initialPoints.map((p) => ({
            time: Math.round(p.time + dt),
            price: p.price + dp,
          }));
          replaceDrawingPointsNoHistory(drag.drawingId, nextPts);
        } else {
          const idx = drag.handleIndex;
          const nextPts = drag.initialPoints.map((p, i) => (i === idx ? pt : { ...p }));
          replaceDrawingPointsNoHistory(drag.drawingId, nextPts);
        }
        return;
      }

      // Live draft preview while moving cursor after first click
      const curDraft = draftRef.current;
      if (curDraft && latestRef.current.activeTool !== 'select') {
        const pt = pixelToPoint(x, y, true);
        if (!pt) return;
        if (curDraft.type === 'long' || curDraft.type === 'short') {
          setDraftDrawing({
            ...curDraft,
            points: buildLongShortPoints(curDraft.points[0], pt, curDraft.type),
          });
        } else if (curDraft.type === 'channel' && curDraft.points.length === 3) {
          setDraftDrawing({
            ...curDraft,
            points: [curDraft.points[0], curDraft.points[1], pt],
          });
        } else {
          setDraftDrawing({
            ...curDraft,
            points: [curDraft.points[0], pt],
          });
        }
        return;
      }

      // Hover hit test in select mode
      if (latestRef.current.activeTool === 'select') {
        const hit = primitiveRef.current?.hitTestDrawing(x, y) ?? null;
        setHoveredDrawingId(hit ? hit.drawingId : null);
      }
    };

    const onPointerUp = () => {
      if (brushActiveRef.current) {
        const finished = brushActiveRef.current.drawing;
        brushActiveRef.current = null;
        setDraftDrawing(null);
        if (finished.points.length >= 2) {
          const committed: ChartDrawing = {
            ...finished,
            id: `draw:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`,
          };
          addDrawing(committed);
          setSelectedDrawingId(committed.id);
        }
        if (!latestRef.current.keepDrawingMode) setActiveTool('select');
        return;
      }

      if (dragStateRef.current) {
        dragStateRef.current = null;
        if (latestRef.current.activeTool === 'select') {
          chartRef.current?.applyOptions({ handleScroll: { pressedMouseMove: true } });
        }
      }
    };

    const onDoubleClick = (ev: MouseEvent) => {
      if (latestRef.current.activeTool !== 'select') return;
      const { x, y } = getLocalXY(ev);
      const hit = primitiveRef.current?.hitTestDrawing(x, y);
      if (!hit) return;
      const target = latestRef.current.drawings.find((d) => d.id === hit.drawingId);
      if (target && target.type === 'text') {
        setTextEditor({
          x,
          y,
          time: target.points[0].time,
          price: target.points[0].price,
          editingId: target.id,
          value: target.text ?? '',
        });
      }
    };

    el.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    el.addEventListener('dblclick', onDoubleClick);

    return () => {
      el.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      el.removeEventListener('dblclick', onDoubleClick);
    };
  }, [containerRef, chartRef, pixelToPoint, addDrawing, replaceDrawingPointsNoHistory, snapshotHistoryBeforeDrag]);

  // Keyboard shortcuts (Esc, Delete/Backspace, Ctrl/Cmd+Z, single-key tool triggers)
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      const target = ev.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
        return;
      }

      if (ev.key === 'Escape') {
        if (textEditor) {
          setTextEditor(null);
        } else if (draftRef.current) {
          setDraftDrawing(null);
          brushActiveRef.current = null;
        } else if (activeTool !== 'select') {
          setActiveTool('select');
        } else if (selectedDrawingId) {
          setSelectedDrawingId(null);
        }
        return;
      }

      if ((ev.key === 'Delete' || ev.key === 'Backspace') && selectedDrawingId) {
        ev.preventDefault();
        deleteDrawing(selectedDrawingId);
        setSelectedDrawingId(null);
        return;
      }

      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'z') {
        ev.preventDefault();
        undo();
        return;
      }

      if (ev.altKey && !ev.ctrlKey && !ev.metaKey) {
        const k = ev.key.toLowerCase();
        if (k === 't') setActiveTool('trendline');
        else if (k === 'h') setActiveTool('hline');
        else if (k === 'v') setActiveTool('vline');
        else if (k === 'f') setActiveTool('fib');
        else if (k === 'r') setActiveTool('rect');
        else if (k === 'c') setActiveTool('channel');
        else if (k === 'm') setActiveTool('measure');
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeTool, selectedDrawingId, textEditor, deleteDrawing, undo]);

  const selectedDrawing = useMemo(
    () => drawings.find((d) => d.id === selectedDrawingId) ?? null,
    [drawings, selectedDrawingId]
  );

  const commitTextNote = useCallback(
    (text: string) => {
      if (!textEditor) return;
      const trimmed = text.trim();
      if (textEditor.editingId) {
        if (trimmed) {
          updateDrawing(textEditor.editingId, { text: trimmed }, true);
        }
      } else if (trimmed) {
        const committed: ChartDrawing = {
          id: `draw:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`,
          symbol: latestRef.current.symbol,
          timeframe: latestRef.current.timeframe,
          type: 'text',
          points: [{ time: textEditor.time, price: textEditor.price }],
          color: defaultColorForTool('text'),
          lineWidth: 2,
          lineStyle: 'solid',
          fillOpacity: 0.15,
          extendRight: false,
          locked: false,
          visible: true,
          text: trimmed,
          createdAt: Date.now(),
        };
        addDrawing(committed);
        setSelectedDrawingId(committed.id);
      }
      setTextEditor(null);
      if (!latestRef.current.keepDrawingMode) setActiveTool('select');
    },
    [textEditor, addDrawing, updateDrawing]
  );

  const openEditSelectedText = useCallback(() => {
    if (!selectedDrawing || selectedDrawing.type !== 'text') return;
    const chart = chartRef.current;
    const series = seriesRef.current;
    const pt = selectedDrawing.points[0];
    const x = chart?.timeScale().timeToCoordinate(pt.time as never) ?? 120;
    const y = series?.priceToCoordinate(pt.price) ?? 120;
    setTextEditor({
      x: Number(x),
      y: Number(y),
      time: pt.time,
      price: pt.price,
      editingId: selectedDrawing.id,
      value: selectedDrawing.text ?? '',
    });
  }, [selectedDrawing, chartRef, seriesRef]);

  return {
    activeTool,
    setActiveTool: (tool: DrawingToolType) => {
      setDraftDrawing(null);
      brushActiveRef.current = null;
      if (tool !== 'select' && !showDrawings) {
        setShowDrawings(true);
      }
      setActiveTool(tool);
    },
    magnetEnabled,
    setMagnetEnabled,
    keepDrawingMode,
    setKeepDrawingMode,
    showDrawings,
    setShowDrawings,
    drawings,
    selectedDrawing,
    selectedDrawingId,
    setSelectedDrawingId,
    hoveredDrawingId,
    draftDrawing,
    canUndo,
    updateDrawing,
    deleteDrawing: (id: string) => {
      deleteDrawing(id);
      if (selectedDrawingId === id) setSelectedDrawingId(null);
    },
    clearAllDrawings: () => {
      clearAllDrawings();
      setSelectedDrawingId(null);
      setDraftDrawing(null);
    },
    undo,
    textEditor,
    setTextEditor,
    commitTextNote,
    openEditSelectedText,
    isDrawingInteractive: activeTool !== 'select' || hoveredDrawingId !== null,
  };
}
