import {
  CandlestickSeries,
  ColorType,
  createChart,
  CrosshairMode,
  LineSeries,
  LineStyle,
  PriceScaleMode,
  type AutoscaleInfo,
  type IChartApi,
  type ISeriesApi,
  type SeriesType,
  type Time,
} from 'lightweight-charts';
import { Layers, RotateCcw, X, ZoomIn, ZoomOut } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { getInstrumentMeta } from '../../shared/constants/index.ts';
import type {
  AdvancedSRReport,
  Candle,
  InstrumentSymbol,
  LiveQuote,
  Timeframe,
} from '../../shared/types/index.ts';
import { ChartDrawingToolbar } from '../charts/drawings/ChartDrawingToolbar.tsx';
import {
  ChartTextNoteModal,
  DrawingPropertiesBar,
} from '../charts/drawings/DrawingPropertiesBar.tsx';
import { useChartDrawingController } from '../charts/drawings/useChartDrawingController.ts';
import {
  AdvancedSROverlayPrimitive,
  type FocusedGuideLine,
  type FocusedSRSetup,
  type SRLayerVisibility,
} from './sr-overlay-primitive.ts';

export const DEFAULT_SR_LAYERS: SRLayerVisibility = {
  zones: false,
  keyLevelsOnly: false,
  flipsOnly: false,
  volumeProfile: false,
  dynamicSr: false,
  trendlines: false,
  fibSessions: false,
  pivots: false,
  roundNumbers: false,
  liquidity: false,
  marketStructure: false,
  breakoutRetestMarkers: false,
  setupLevels: false,
  manualDrawings: false,
};

export const SR_DISPLAY_PRESETS: ReadonlyArray<{
  id: 'simple' | 'pa_pro' | 'institutional';
  label: string;
  description: string;
  layers: SRLayerVisibility;
}> = [
  {
    id: 'simple',
    label: 'Simple S&R',
    description: 'Nearest key zones + active trade plan',
    layers: {
      ...DEFAULT_SR_LAYERS,
      zones: true,
      keyLevelsOnly: true,
      setupLevels: true,
    },
  },
  {
    id: 'pa_pro',
    label: 'Price Action Pro',
    description: 'Key zones, trendlines, swings, markers & setup',
    layers: {
      ...DEFAULT_SR_LAYERS,
      zones: true,
      keyLevelsOnly: true,
      trendlines: true,
      marketStructure: true,
      breakoutRetestMarkers: true,
      setupLevels: true,
    },
  },
  {
    id: 'institutional',
    label: 'Institutional',
    description: 'Zones, Volume Profile, VWAP/EMAs, Pivots, Liquidity',
    layers: {
      ...DEFAULT_SR_LAYERS,
      zones: true,
      volumeProfile: true,
      dynamicSr: true,
      pivots: true,
      liquidity: true,
      breakoutRetestMarkers: true,
      setupLevels: true,
    },
  },
];

export function AdvancedSRChart({
  symbol,
  timeframe,
  report,
  liveCandles,
  liveQuote,
  loading = false,
  timezone,
  layers,
  onToggleLayer,
  onSetLayer,
  onSetAllLayers,
  onApplyPreset,
  selectedZoneId,
  onSelectZone,
  focusedGuide = null,
  onClearFocusedGuide,
  focusedSetup = null,
  onClearFocusedSetup,
  focusNonce,
  focusSetupNonce = 0,
  simpleMode = false,
}: {
  symbol: InstrumentSymbol;
  timeframe: Timeframe;
  report: AdvancedSRReport | null;
  liveCandles?: Candle[];
  liveQuote?: LiveQuote;
  loading?: boolean;
  timezone: string;
  layers: SRLayerVisibility;
  onToggleLayer: (key: keyof SRLayerVisibility) => void;
  onSetLayer?: (key: keyof SRLayerVisibility, value: boolean) => void;
  onSetAllLayers?: (enabled: boolean) => void;
  onApplyPreset?: (layers: SRLayerVisibility) => void;
  selectedZoneId: string | null;
  onSelectZone: (zoneId: string | null) => void;
  focusedGuide?: FocusedGuideLine | null;
  onClearFocusedGuide?: () => void;
  focusedSetup?: FocusedSRSetup | null;
  onClearFocusedSetup?: () => void;
  focusNonce: number;
  focusSetupNonce?: number;
  simpleMode?: boolean;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<SeriesType> | null>(null);
  const vwapSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const avwapHighSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const avwapLowSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const ema20SeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const ema50SeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const ema200SeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const primitiveRef = useRef<AdvancedSROverlayPrimitive | null>(null);

  const onSelectZoneRef = useRef(onSelectZone);
  onSelectZoneRef.current = onSelectZone;
  const selectedZoneIdRef = useRef(selectedZoneId);
  selectedZoneIdRef.current = selectedZoneId;

  const [displayMenuOpen, setDisplayMenuOpen] = useState(false);
  const [simpleAdvancedOpen, setSimpleAdvancedOpen] = useState(false);
  const displayMenuRef = useRef<HTMLDivElement | null>(null);
  const [priceScaleMode, setPriceScaleMode] = useState<'normal' | 'percent' | 'log'>('normal');
  const [seriesVersion, setSeriesVersion] = useState(0);
  const [hoveredZoneId, setHoveredZoneId] = useState<string | null>(null);
  const [selectedMarkerId, setSelectedMarkerId] = useState<string | null>(null);
  const [selectedTrendlineId, setSelectedTrendlineId] = useState<string | null>(null);
  const [crosshairData, setCrosshairData] = useState<{
    o: number;
    h: number;
    l: number;
    c: number;
    timeStr: string;
    vwap?: number;
    avwapHigh?: number;
    avwapLow?: number;
    ema20?: number;
    ema50?: number;
    ema200?: number;
  } | null>(null);

  const effectiveLayers = useMemo<SRLayerVisibility>(
    () =>
      simpleMode && !simpleAdvancedOpen
        ? {
            ...DEFAULT_SR_LAYERS,
            zones: true,
            keyLevelsOnly: true,
            setupLevels: true,
          }
        : layers,
    [simpleMode, simpleAdvancedOpen, layers]
  );

  const focusedSetupRef = useRef<FocusedSRSetup | null>(focusedSetup);
  focusedSetupRef.current = focusedSetup;
  const activeSetupBoundsRef = useRef<{ entryPrice: number; stopLoss: number; tp2: number } | null>(null);

  const lastFittedKeyRef = useRef<string | null>(null);
  const syncedMetaRef = useRef<{
    key: string;
    count: number;
    firstTime: number;
    lastTime: number;
    lastDynTime: number;
  } | null>(null);
  const appliedFocusNonceRef = useRef<number>(0);
  const appliedSetupNonceRef = useRef<number>(0);

  const meta = getInstrumentMeta(symbol);
  const precision = meta.pricePrecision;
  const minMove = meta.minMove;

  const activeCandles = useMemo(() => {
    if (!report || report.symbol !== symbol || report.timeframe !== timeframe) return [];
    const base = report.candles;
    if (base.length === 0) return base;
    const out = [...base];
    let lastTime = out[out.length - 1].time;

    if (Array.isArray(liveCandles) && liveCandles.length > 0) {
      for (const lc of liveCandles) {
        if (lc.time === lastTime) {
          out[out.length - 1] = lc;
        } else if (lc.time > lastTime) {
          out.push(lc);
          lastTime = lc.time;
        }
      }
    }

    if (liveQuote && Number.isFinite(liveQuote.price) && liveQuote.price > 0) {
      const last = out[out.length - 1];
      if (liveQuote.price !== last.close || liveQuote.price > last.high || liveQuote.price < last.low) {
        out[out.length - 1] = {
          ...last,
          close: liveQuote.price,
          high: Math.max(last.high, liveQuote.price),
          low: Math.min(last.low, liveQuote.price),
        };
      }
    }
    return out;
  }, [report, symbol, timeframe, liveCandles, liveQuote]);

  useEffect(() => {
    setSelectedMarkerId(null);
    setSelectedTrendlineId(null);
  }, [symbol, timeframe]);

  const drawingCtrl = useChartDrawingController({
    containerRef,
    chartRef,
    seriesRef: candleSeriesRef,
    seriesVersion,
    symbol,
    timeframe,
    candles: activeCandles,
    precision,
    controlledShowDrawings: effectiveLayers.manualDrawings,
    onSetShowDrawings: (v) => {
      if (onSetLayer) onSetLayer('manualDrawings', v);
      else if (layers.manualDrawings !== v) onToggleLayer('manualDrawings');
    },
  });

  const handleSelectDrawingTool = (tool: typeof drawingCtrl.activeTool) => {
    drawingCtrl.setActiveTool(tool);
    if (tool !== 'select' && !layers.manualDrawings) {
      if (onSetLayer) onSetLayer('manualDrawings', true);
      else onToggleLayer('manualDrawings');
    }
  };

  useEffect(() => {
    if (!displayMenuOpen) return;
    const onDown = (ev: MouseEvent) => {
      if (displayMenuRef.current && !displayMenuRef.current.contains(ev.target as Node)) {
        setDisplayMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [displayMenuOpen]);
  const drawingActiveRef = useRef(false);
  drawingActiveRef.current =
    drawingCtrl.activeTool !== 'select' || drawingCtrl.hoveredDrawingId !== null;
  const activeToolRef = useRef(drawingCtrl.activeTool);
  activeToolRef.current = drawingCtrl.activeTool;

  // Initialize Chart once per timezone
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const chart = createChart(el, {
      width: Math.max(320, el.clientWidth),
      height: Math.max(420, el.clientHeight),
      layout: {
        background: { type: ColorType.Solid, color: '#0B0E14' },
        textColor: '#8B949E',
        fontFamily: '"JetBrains Mono", monospace',
        fontSize: 11,
      },
      grid: {
        vertLines: { color: '#161B26' },
        horzLines: { color: '#161B26' },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: '#38BDF8', width: 1, style: 2, labelBackgroundColor: '#1C2331' },
        horzLine: { color: '#38BDF8', width: 1, style: 2, labelBackgroundColor: '#1C2331' },
      },
      rightPriceScale: {
        borderColor: '#222938',
        scaleMargins: { top: 0.08, bottom: 0.08 },
        autoScale: true,
      },
      timeScale: {
        borderColor: '#222938',
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 12,
        minBarSpacing: 2,
      },
      handleScroll: {
        mouseWheel: true,
        pressedMouseMove: true,
        horzTouchDrag: true,
        vertTouchDrag: true,
      },
      handleScale: {
        axisPressedMouseMove: { time: true, price: true },
        axisDoubleClickReset: { time: true, price: true },
        mouseWheel: true,
        pinch: true,
      },
      kineticScroll: {
        mouse: true,
        touch: true,
      },
      localization: {
        timeFormatter: (time: Time) => {
          const sec = typeof time === 'number' ? time : 0;
          return new Intl.DateTimeFormat('en-GB', {
            timeZone: timezone,
            month: 'short',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
          }).format(new Date(sec * 1000));
        },
      },
    });

    chartRef.current = chart;

    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (width > 0 && height > 0) {
          chart.applyOptions({ width, height });
        }
      }
    });
    ro.observe(el);

    chart.subscribeCrosshairMove((param) => {
      if (!param.point) {
        setCrosshairData(null);
        setHoveredZoneId(null);
        el.style.cursor = 'crosshair';
        return;
      }
      const hit = primitiveRef.current?.hitTest(param.point.x, param.point.y) ?? null;
      setHoveredZoneId(hit && hit.hitKind === 'zone' ? hit.zoneId : null);
      el.style.cursor =
        activeToolRef.current !== 'select'
          ? 'crosshair'
          : hit || drawingActiveRef.current
            ? 'pointer'
            : 'crosshair';

      if (param.time && candleSeriesRef.current) {
        const bar = param.seriesData.get(candleSeriesRef.current) as
          | { open?: number; high?: number; low?: number; close?: number }
          | undefined;
        if (bar && typeof bar.close === 'number') {
          const sec = typeof param.time === 'number' ? param.time : 0;
          const timeStr = new Intl.DateTimeFormat('en-GB', {
            timeZone: timezone,
            month: 'short',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
          }).format(new Date(sec * 1000));
          const vwapVal = vwapSeriesRef.current
            ? (param.seriesData.get(vwapSeriesRef.current) as { value?: number } | undefined)?.value
            : undefined;
          const avH = avwapHighSeriesRef.current
            ? (param.seriesData.get(avwapHighSeriesRef.current) as { value?: number } | undefined)?.value
            : undefined;
          const avL = avwapLowSeriesRef.current
            ? (param.seriesData.get(avwapLowSeriesRef.current) as { value?: number } | undefined)?.value
            : undefined;
          const e20 = ema20SeriesRef.current
            ? (param.seriesData.get(ema20SeriesRef.current) as { value?: number } | undefined)?.value
            : undefined;
          const e50 = ema50SeriesRef.current
            ? (param.seriesData.get(ema50SeriesRef.current) as { value?: number } | undefined)?.value
            : undefined;
          const e200 = ema200SeriesRef.current
            ? (param.seriesData.get(ema200SeriesRef.current) as { value?: number } | undefined)?.value
            : undefined;

          setCrosshairData({
            o: bar.open ?? bar.close,
            h: bar.high ?? bar.close,
            l: bar.low ?? bar.close,
            c: bar.close,
            timeStr,
            vwap: vwapVal,
            avwapHigh: avH,
            avwapLow: avL,
            ema20: e20,
            ema50: e50,
            ema200: e200,
          });
        }
      }
    });

    let pointerDownPos: { x: number; y: number } | null = null;
    const handlePointerDown = (ev: PointerEvent) => {
      if (ev.button !== 0) return;
      pointerDownPos = { x: ev.clientX, y: ev.clientY };
    };
    const handleClick = (ev: MouseEvent) => {
      if (activeToolRef.current !== 'select') return;
      if (pointerDownPos) {
        const dx = ev.clientX - pointerDownPos.x;
        const dy = ev.clientY - pointerDownPos.y;
        pointerDownPos = null;
        if (dx * dx + dy * dy > 25) {
          return;
        }
      }
      const rect = el.getBoundingClientRect();
      const hit = primitiveRef.current?.hitTest(ev.clientX - rect.left, ev.clientY - rect.top);
      if (hit) {
        if (hit.hitKind === 'marker') {
          setSelectedMarkerId((prev) => (prev === hit.objectId ? null : hit.objectId));
          setSelectedTrendlineId(null);
        } else if (hit.hitKind === 'trendline') {
          setSelectedTrendlineId((prev) => (prev === hit.objectId ? null : hit.objectId));
          setSelectedMarkerId(null);
        } else {
          onSelectZoneRef.current(hit.zoneId);
          setSelectedMarkerId(null);
          setSelectedTrendlineId(null);
        }
      } else {
        if (selectedZoneIdRef.current !== null) {
          onSelectZoneRef.current(null);
        }
        setSelectedMarkerId(null);
        setSelectedTrendlineId(null);
      }
    };
    el.addEventListener('pointerdown', handlePointerDown);
    el.addEventListener('click', handleClick);

    return () => {
      el.removeEventListener('pointerdown', handlePointerDown);
      el.removeEventListener('click', handleClick);
      ro.disconnect();
      primitiveRef.current = null;
      candleSeriesRef.current = null;
      vwapSeriesRef.current = null;
      avwapHighSeriesRef.current = null;
      avwapLowSeriesRef.current = null;
      ema20SeriesRef.current = null;
      ema50SeriesRef.current = null;
      ema200SeriesRef.current = null;
      chart.remove();
      chartRef.current = null;
    };
  }, [timezone]);

  // Recreate series cleanly whenever instrument symbol changes so price scales reset properly
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;

    const removeIfPresent = (s: ISeriesApi<SeriesType> | null) => {
      if (!s) return;
      try {
        chart.removeSeries(s);
      } catch {
        // ignore
      }
    };

    if (candleSeriesRef.current && primitiveRef.current) {
      try {
        candleSeriesRef.current.detachPrimitive(primitiveRef.current);
      } catch {
        // ignore
      }
    }
    removeIfPresent(candleSeriesRef.current);
    removeIfPresent(vwapSeriesRef.current);
    removeIfPresent(avwapHighSeriesRef.current);
    removeIfPresent(avwapLowSeriesRef.current);
    removeIfPresent(ema20SeriesRef.current);
    removeIfPresent(ema50SeriesRef.current);
    removeIfPresent(ema200SeriesRef.current);

    candleSeriesRef.current = null;
    vwapSeriesRef.current = null;
    avwapHighSeriesRef.current = null;
    avwapLowSeriesRef.current = null;
    ema20SeriesRef.current = null;
    ema50SeriesRef.current = null;
    ema200SeriesRef.current = null;
    primitiveRef.current = null;

    const priceFormat = { type: 'price' as const, precision, minMove };

    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor: '#0ECB81',
      downColor: '#F6465D',
      borderUpColor: '#0ECB81',
      borderDownColor: '#F6465D',
      wickUpColor: '#0ECB81',
      wickDownColor: '#F6465D',
      priceFormat,
      autoscaleInfoProvider: (original: () => AutoscaleInfo | null): AutoscaleInfo | null => {
        const res = original();
        if (!res || !res.priceRange) return res;
        const pts: number[] = [];
        const fs = focusedSetupRef.current;
        if (fs) {
          pts.push(fs.entryPrice, fs.stopLoss, fs.tp1, fs.tp2);
        } else if (activeSetupBoundsRef.current) {
          pts.push(
            activeSetupBoundsRef.current.entryPrice,
            activeSetupBoundsRef.current.stopLoss,
            activeSetupBoundsRef.current.tp2
          );
        }
        if (pts.length === 0) return res;
        let min = res.priceRange.minValue;
        let max = res.priceRange.maxValue;
        for (const v of pts) {
          if (Number.isFinite(v)) {
            if (v < min) min = v;
            if (v > max) max = v;
          }
        }
        const span = Math.max(1e-8, max - min);
        return {
          ...res,
          priceRange: {
            minValue: min - span * 0.05,
            maxValue: max + span * 0.05,
          },
        };
      },
    });

    const vwapSeries = chart.addSeries(LineSeries, {
      color: '#38BDF8',
      lineWidth: 2,
      lineStyle: LineStyle.Solid,
      lastValueVisible: false,
      priceLineVisible: false,
      priceFormat,
    });
    const avwapHighSeries = chart.addSeries(LineSeries, {
      color: '#FB7185',
      lineWidth: 1,
      lineStyle: LineStyle.Dotted,
      lastValueVisible: false,
      priceLineVisible: false,
      priceFormat,
    });
    const avwapLowSeries = chart.addSeries(LineSeries, {
      color: '#34D399',
      lineWidth: 1,
      lineStyle: LineStyle.Dotted,
      lastValueVisible: false,
      priceLineVisible: false,
      priceFormat,
    });
    const ema20Series = chart.addSeries(LineSeries, {
      color: '#0ECB81',
      lineWidth: 1,
      lastValueVisible: false,
      priceLineVisible: false,
      priceFormat,
    });
    const ema50Series = chart.addSeries(LineSeries, {
      color: '#F59E0B',
      lineWidth: 1,
      lastValueVisible: false,
      priceLineVisible: false,
      priceFormat,
    });
    const ema200Series = chart.addSeries(LineSeries, {
      color: '#A78BFA',
      lineWidth: 2,
      lineStyle: LineStyle.Dashed,
      lastValueVisible: false,
      priceLineVisible: false,
      priceFormat,
    });

    const primitive = new AdvancedSROverlayPrimitive({
      report: null,
      layers: effectiveLayers,
      selectedZoneId: null,
      hoveredZoneId: null,
      precision,
    });
    candleSeries.attachPrimitive(primitive);

    chart.priceScale('right').applyOptions({
      autoScale: true,
      mode:
        priceScaleMode === 'percent'
          ? PriceScaleMode.Percentage
          : priceScaleMode === 'log'
            ? PriceScaleMode.Logarithmic
            : PriceScaleMode.Normal,
    });

    candleSeriesRef.current = candleSeries;
    vwapSeriesRef.current = vwapSeries;
    avwapHighSeriesRef.current = avwapHighSeries;
    avwapLowSeriesRef.current = avwapLowSeries;
    ema20SeriesRef.current = ema20Series;
    ema50SeriesRef.current = ema50Series;
    ema200SeriesRef.current = ema200Series;
    primitiveRef.current = primitive;

    lastFittedKeyRef.current = null;
    syncedMetaRef.current = null;
    setCrosshairData(null);
    setHoveredZoneId(null);
    setSeriesVersion((v) => v + 1);
  }, [symbol, timezone, precision, minMove]); // eslint-disable-line react-hooks/exhaustive-deps

  // Price scale mode toggle
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    chart.priceScale('right').applyOptions({
      mode:
        priceScaleMode === 'percent'
          ? PriceScaleMode.Percentage
          : priceScaleMode === 'log'
            ? PriceScaleMode.Logarithmic
            : PriceScaleMode.Normal,
      autoScale: true,
    });
  }, [priceScaleMode]);

  // Toggle visibility of VWAP, AVWAPs & EMAs without resetting data or zoom
  useEffect(() => {
    const showDyn = effectiveLayers.dynamicSr;
    vwapSeriesRef.current?.applyOptions({ visible: showDyn });
    avwapHighSeriesRef.current?.applyOptions({ visible: showDyn });
    avwapLowSeriesRef.current?.applyOptions({ visible: showDyn });
    ema20SeriesRef.current?.applyOptions({ visible: showDyn });
    ema50SeriesRef.current?.applyOptions({ visible: showDyn });
    ema200SeriesRef.current?.applyOptions({ visible: showDyn });
  }, [effectiveLayers.dynamicSr, seriesVersion]);

  // Populate or incrementally update candle & dynamic S&R series without resetting pan/zoom
  useEffect(() => {
    const chart = chartRef.current;
    const candleSeries = candleSeriesRef.current;
    if (
      !chart ||
      !candleSeries ||
      !report ||
      report.symbol !== symbol ||
      report.timeframe !== timeframe ||
      report.candles.length === 0
    ) {
      return;
    }

    const candles = activeCandles;
    const dyn = report.dynamicSeries;
    if (candles.length === 0) return;
    const syncKey = `${report.symbol}:${report.timeframe}:${seriesVersion}`;
    const firstTime = candles[0].time;
    const last = candles[candles.length - 1];
    const prevLast = candles.length >= 2 ? candles[candles.length - 2] : null;
    const lastDyn = dyn.length > 0 ? dyn[dyn.length - 1] : null;
    const prevDyn = dyn.length >= 2 ? dyn[dyn.length - 2] : null;
    const prevMeta = syncedMetaRef.current;

    const canIncrementalUpdate =
      prevMeta !== null &&
      prevMeta.key === syncKey &&
      prevMeta.firstTime === firstTime &&
      candles.length >= prevMeta.count &&
      candles.length <= prevMeta.count + 2 &&
      last.time >= prevMeta.lastTime &&
      (!lastDyn || lastDyn.time >= prevMeta.lastDynTime);

    if (canIncrementalUpdate) {
      try {
        if (prevLast && prevLast.time >= prevMeta.lastTime) {
          candleSeries.update({
            time: prevLast.time as Time,
            open: prevLast.open,
            high: prevLast.high,
            low: prevLast.low,
            close: prevLast.close,
          });
        }
        candleSeries.update({
          time: last.time as Time,
          open: last.open,
          high: last.high,
          low: last.low,
          close: last.close,
        });
        if (lastDyn) {
          if (prevDyn && prevDyn.time >= prevMeta.lastDynTime) {
            vwapSeriesRef.current?.update({ time: prevDyn.time as Time, value: prevDyn.vwap });
            if (prevDyn.avwapHigh !== null) {
              avwapHighSeriesRef.current?.update({ time: prevDyn.time as Time, value: prevDyn.avwapHigh });
            }
            if (prevDyn.avwapLow !== null) {
              avwapLowSeriesRef.current?.update({ time: prevDyn.time as Time, value: prevDyn.avwapLow });
            }
            ema20SeriesRef.current?.update({ time: prevDyn.time as Time, value: prevDyn.ema20 });
            ema50SeriesRef.current?.update({ time: prevDyn.time as Time, value: prevDyn.ema50 });
            ema200SeriesRef.current?.update({ time: prevDyn.time as Time, value: prevDyn.ema200 });
          }
          if (lastDyn.time >= prevMeta.lastDynTime) {
            vwapSeriesRef.current?.update({ time: lastDyn.time as Time, value: lastDyn.vwap });
            if (lastDyn.avwapHigh !== null) {
              avwapHighSeriesRef.current?.update({ time: lastDyn.time as Time, value: lastDyn.avwapHigh });
            }
            if (lastDyn.avwapLow !== null) {
              avwapLowSeriesRef.current?.update({ time: lastDyn.time as Time, value: lastDyn.avwapLow });
            }
            ema20SeriesRef.current?.update({ time: lastDyn.time as Time, value: lastDyn.ema20 });
            ema50SeriesRef.current?.update({ time: lastDyn.time as Time, value: lastDyn.ema50 });
            ema200SeriesRef.current?.update({ time: lastDyn.time as Time, value: lastDyn.ema200 });
          }
        }
        syncedMetaRef.current = {
          key: syncKey,
          count: candles.length,
          firstTime,
          lastTime: last.time,
          lastDynTime: lastDyn ? lastDyn.time : 0,
        };
        return;
      } catch {
        // Fallback to full setData preserving range
      }
    }

    const preserveRange =
      lastFittedKeyRef.current === syncKey && prevMeta !== null && prevMeta.key === syncKey
        ? chart.timeScale().getVisibleLogicalRange()
        : null;

    candleSeries.setData(
      candles.map((c) => ({
        time: c.time as Time,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
      }))
    );
    vwapSeriesRef.current?.setData(dyn.map((d) => ({ time: d.time as Time, value: d.vwap })));
    avwapHighSeriesRef.current?.setData(
      dyn
        .filter((d) => d.avwapHigh !== null)
        .map((d) => ({ time: d.time as Time, value: d.avwapHigh! }))
    );
    avwapLowSeriesRef.current?.setData(
      dyn
        .filter((d) => d.avwapLow !== null)
        .map((d) => ({ time: d.time as Time, value: d.avwapLow! }))
    );
    ema20SeriesRef.current?.setData(dyn.map((d) => ({ time: d.time as Time, value: d.ema20 })));
    ema50SeriesRef.current?.setData(dyn.map((d) => ({ time: d.time as Time, value: d.ema50 })));
    ema200SeriesRef.current?.setData(dyn.map((d) => ({ time: d.time as Time, value: d.ema200 })));

    syncedMetaRef.current = {
      key: syncKey,
      count: candles.length,
      firstTime,
      lastTime: last.time,
      lastDynTime: lastDyn ? lastDyn.time : 0,
    };

    if (lastFittedKeyRef.current !== syncKey) {
      lastFittedKeyRef.current = syncKey;
      chart.priceScale('right').applyOptions({ autoScale: true });
      const total = candles.length;
      const visibleBars = Math.min(total, 140);
      chart.timeScale().setVisibleLogicalRange({
        from: Math.max(0, total - visibleBars),
        to: total + 8,
      });
    } else if (preserveRange) {
      chart.timeScale().setVisibleLogicalRange(preserveRange);
    }
  }, [report, activeCandles, symbol, timeframe, seriesVersion]);

  // Sync canvas overlay primitive state and active setup price bounds
  useEffect(() => {
    const matchedReport =
      report && report.symbol === symbol && report.timeframe === timeframe
        ? { ...report, candles: activeCandles.length > 0 ? activeCandles : report.candles }
        : null;
    const activeReady =
      effectiveLayers.setupLevels && matchedReport
        ? (matchedReport.smartSetups ?? []).find(
            (s) => s.status === 'TRIGGERED' && s.stage === 'RETEST_CONFIRMED'
          )
        : undefined;
    activeSetupBoundsRef.current = activeReady
      ? {
          entryPrice: activeReady.entryPrice,
          stopLoss: activeReady.stopLoss,
          tp2: activeReady.tp2,
        }
      : null;

    primitiveRef.current?.updateState({
      report: matchedReport,
      layers: effectiveLayers,
      selectedZoneId,
      hoveredZoneId,
      selectedMarkerId,
      selectedTrendlineId,
      focusedGuide,
      focusedSetup,
      precision,
    });
    if (focusedSetup && chartRef.current) {
      chartRef.current.priceScale('right').applyOptions({ autoScale: true });
    }
  }, [
    report,
    activeCandles,
    symbol,
    timeframe,
    effectiveLayers,
    selectedZoneId,
    hoveredZoneId,
    selectedMarkerId,
    selectedTrendlineId,
    focusedGuide,
    focusedSetup,
    precision,
    seriesVersion,
  ]);

  // Focus chart cleanly around a zone selected from the Confluence Matrix (once per focus click)
  useEffect(() => {
    if (!focusNonce || appliedFocusNonceRef.current === focusNonce) return;
    if (
      !selectedZoneId ||
      !report ||
      report.symbol !== symbol ||
      report.timeframe !== timeframe ||
      !chartRef.current ||
      report.candles.length === 0
    ) {
      return;
    }
    const zone = report.zones.find((z) => z.id === selectedZoneId);
    if (!zone) return;

    appliedFocusNonceRef.current = focusNonce;
    const candles = report.candles;
    const total = candles.length;
    const anchorTime = zone.flippedAtTime ?? zone.lastTest ?? zone.firstDetection;

    let lo = 0;
    let hi = total - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (candles[mid].time < anchorTime) lo = mid + 1;
      else hi = mid;
    }

    const fromLogical = Math.max(0, Math.min(total - 80, lo - 24));
    const toLogical = total + 8;

    chartRef.current.priceScale('right').applyOptions({ autoScale: true });
    chartRef.current.timeScale().setVisibleLogicalRange({
      from: fromLogical,
      to: toLogical,
    });
  }, [focusNonce, selectedZoneId, report, symbol, timeframe]);

  // Scroll chart to a focused trade setup or historical signal (once per focus click, after target symbol/timeframe data settles)
  useEffect(() => {
    if (!focusSetupNonce || appliedSetupNonceRef.current === focusSetupNonce) return;
    if (
      !focusedSetup ||
      !report ||
      report.symbol !== symbol ||
      report.timeframe !== timeframe ||
      !chartRef.current ||
      report.candles.length === 0
    ) {
      return;
    }
    if (
      (focusedSetup.symbol && focusedSetup.symbol !== symbol) ||
      (focusedSetup.timeframe && focusedSetup.timeframe !== timeframe)
    ) {
      return;
    }
    appliedSetupNonceRef.current = focusSetupNonce;
    const candles = report.candles;
    const total = candles.length;

    const findBarIdx = (tSec: number) => {
      let lo = 0;
      let hi = total - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (candles[mid].time < tSec) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };

    const entryIdx = findBarIdx(focusedSetup.entryTimeSec);
    const exitIdx = focusedSetup.exitTimeSec ? findBarIdx(focusedSetup.exitTimeSec) : total - 1;
    const span = Math.max(40, exitIdx - entryIdx + 36);
    const fromLogical = Math.max(0, entryIdx - 18);
    const toLogical = Math.min(total + 10, fromLogical + span);

    chartRef.current.priceScale('right').applyOptions({ autoScale: true });
    chartRef.current.timeScale().setVisibleLogicalRange({
      from: fromLogical,
      to: toLogical,
    });
    // Force a follow-up autoScale frame after logical range updates so SL & TP2 always stay in viewport
    requestAnimationFrame(() => {
      chartRef.current?.priceScale('right').applyOptions({ autoScale: true });
    });
  }, [focusSetupNonce, focusedSetup, report, symbol, timeframe, seriesVersion]);

  const handleZoom = (factor: number) => {
    const ts = chartRef.current?.timeScale();
    if (!ts) return;
    const range = ts.getVisibleLogicalRange();
    if (!range) return;
    const span = range.to - range.from;
    const nextSpan = Math.max(18, Math.min(450, span * factor));
    const center = (range.from + range.to) / 2;
    ts.setVisibleLogicalRange({
      from: center - nextSpan / 2,
      to: center + nextSpan / 2,
    });
  };

  const handleResetView = () => {
    const chart = chartRef.current;
    if (!chart) return;
    chart.priceScale('right').applyOptions({ autoScale: true });
    if (!report || report.candles.length === 0) return;
    const total = report.candles.length;
    const visibleBars = Math.min(total, 140);
    chart.timeScale().setVisibleLogicalRange({
      from: Math.max(0, total - visibleBars),
      to: total + 8,
    });
  };

  const layerGroups: Array<{
    title: string;
    items: Array<{ key: keyof SRLayerVisibility; label: string; hint: string }>;
  }> = [
    {
      title: 'Support & Resistance + Price Action',
      items: [
        {
          key: 'zones',
          label: 'Support & Resistance Zones',
          hint: 'Green floor boxes (buyers) & red ceiling boxes (sellers)',
        },
        {
          key: 'keyLevelsOnly',
          label: 'Keep Only Nearest Key Levels',
          hint: 'Shows only the 4 closest floors & 4 closest ceilings',
        },
        {
          key: 'flipsOnly',
          label: 'Show Flipped Zones Only (R→S / S→R)',
          hint: 'Broken resistance turned support or vice versa',
        },
        {
          key: 'trendlines',
          label: 'Auto Trendlines',
          hint: 'Green up-trendline support & red down-trendline resistance',
        },
        {
          key: 'marketStructure',
          label: 'Trend Swing Labels (HH/HL/LH/LL)',
          hint: 'Higher Highs/Lows & trend break labels (BOS / CHoCH)',
        },
      ],
    },
    {
      title: 'Breakout, Retest & Trade Setups',
      items: [
        {
          key: 'breakoutRetestMarkers',
          label: 'Breakout, Retest & Sweep Signals',
          hint: 'Approaching level, confirmed breakouts, retests & fakeout sweeps',
        },
        {
          key: 'setupLevels',
          label: 'Active Setup Plan (Entry / SL / Targets)',
          hint: 'Draws the clearest active Entry Zone, Stop Loss & Targets',
        },
      ],
    },
    {
      title: 'Institutional Indicators & Drawings',
      items: [
        {
          key: 'volumeProfile',
          label: 'Volume Profile (POC / Value Area)',
          hint: 'High-volume price magnets where big orders traded',
        },
        {
          key: 'dynamicSr',
          label: 'Moving Averages & VWAP',
          hint: 'VWAP, Anchored VWAPs, EMA 20 / 50 / 200',
        },
        {
          key: 'fibSessions',
          label: 'Fibonacci Golden Pocket & Sessions',
          hint: '0.618–0.65 pullback zone & Asian/London/NY highs & lows',
        },
        {
          key: 'pivots',
          label: 'Daily / Weekly Pivots & PDH/PDL',
          hint: 'Classic & Camarilla pivot levels + prior day high/low',
        },
        {
          key: 'roundNumbers',
          label: 'Round Psychological Levels',
          hint: 'Big round numbers (e.g. .00, .50, 000)',
        },
        {
          key: 'liquidity',
          label: 'Liquidity Pools (Equal Highs/Lows)',
          hint: 'Stop-hunt target highs and lows',
        },
        {
          key: 'manualDrawings',
          label: 'My Manual Chart Drawings',
          hint: 'Lines, boxes, text & fibs you drew with the left toolbar',
        },
      ],
    },
  ];

  const allToggleKeys: Array<keyof SRLayerVisibility> = layerGroups.flatMap((g) =>
    g.items.map((i) => i.key)
  );
  const enabledLayerCount = allToggleKeys.filter((k) => effectiveLayers[k]).length;

  const activeReport =
    report && report.symbol === symbol && report.timeframe === timeframe ? report : null;
  const latestCandle = activeCandles[activeCandles.length - 1];
  const latestDyn = activeReport?.dynamicSeries[activeReport.dynamicSeries.length - 1];
  const displayBar = crosshairData ?? (latestCandle
    ? {
        o: latestCandle.open,
        h: latestCandle.high,
        l: latestCandle.low,
        c: latestCandle.close,
        timeStr: 'Live',
        vwap: latestDyn?.vwap,
        avwapHigh: latestDyn?.avwapHigh ?? undefined,
        avwapLow: latestDyn?.avwapLow ?? undefined,
        ema20: latestDyn?.ema20,
        ema50: latestDyn?.ema50,
        ema200: latestDyn?.ema200,
      }
    : null);

  const hoveredZone = useMemo(
    () => (hoveredZoneId && activeReport ? activeReport.zones.find((z) => z.id === hoveredZoneId) ?? null : null),
    [hoveredZoneId, activeReport]
  );

  const selectedMarker = useMemo(
    () =>
      selectedMarkerId && activeReport
        ? (activeReport.breakoutRetestMarkers ?? []).find((m) => m.id === selectedMarkerId) ?? null
        : null,
    [selectedMarkerId, activeReport]
  );

  const selectedTrendline = useMemo(
    () =>
      selectedTrendlineId && activeReport
        ? activeReport.trendlines.find((t) => t.id === selectedTrendlineId) ?? null
        : null,
    [selectedTrendlineId, activeReport]
  );

  const handleApplyPresetLayers = (presetLayers: SRLayerVisibility) => {
    if (onApplyPreset) {
      onApplyPreset(presetLayers);
      return;
    }
    if (onSetLayer) {
      for (const k of Object.keys(DEFAULT_SR_LAYERS) as (keyof SRLayerVisibility)[]) {
        onSetLayer(k, presetLayers[k]);
      }
    }
  };

  return (
    <div className="border border-[#222938] bg-[#12161F]">
      {/* Chart Display Settings Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#222938] px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          {simpleMode && !simpleAdvancedOpen ? (
            <span className="text-xs font-medium text-[#C9D1D9]">
              Clean S&amp;R Chart · Showing Support, Resistance &amp; Active Trade Plan
            </span>
          ) : (
            <>
              <div className="relative" ref={displayMenuRef}>
                <button
                  type="button"
                  onClick={() => setDisplayMenuOpen((o) => !o)}
                  aria-expanded={displayMenuOpen}
                  className={`flex items-center gap-1.5 rounded border px-2.5 py-1 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                    displayMenuOpen || enabledLayerCount > 0
                      ? 'border-[#38BDF8]/60 bg-[#162032] text-[#38BDF8]'
                      : 'border-[#222938] bg-[#0B0E14] text-[#C9D1D9] hover:border-[#38BDF8]/50 hover:text-white'
                  }`}
                >
                  <Layers className="h-3.5 w-3.5" />
                  <span>Chart Display Settings</span>
                  <span className="font-mono text-[11px] text-[#7DD3FC] tabular-nums">
                    {enabledLayerCount}/{allToggleKeys.length} Visible
                  </span>
                </button>

                {displayMenuOpen && (
                  <div className="absolute left-0 top-full z-40 mt-1 max-h-[75vh] w-80 overflow-y-auto border border-[#2B3548] bg-[#12161F] p-3 shadow-2xl">
                    <div className="mb-2 flex items-center justify-between border-b border-[#222938] pb-2">
                      <div>
                        <div className="text-xs font-semibold text-[#E6EDF3]">
                          Chart Display Controls
                        </div>
                        <div className="text-[10px] text-[#8B949E]">
                          Simple S&amp;R starts active in Simple View. Detection &amp; alerts always run.
                        </div>
                      </div>
                      <div className="flex items-center gap-2 font-mono text-[10px]">
                        {onSetAllLayers && (
                          <>
                            <button
                              type="button"
                              onClick={() => onSetAllLayers(true)}
                              className="text-[#38BDF8] hover:underline cursor-pointer whitespace-nowrap"
                            >
                              All On
                            </button>
                            <button
                              type="button"
                              onClick={() => onSetAllLayers(false)}
                              className="text-[#8B949E] hover:text-white cursor-pointer whitespace-nowrap"
                            >
                              Hide All
                            </button>
                          </>
                        )}
                      </div>
                    </div>

                    {/* One-click Quick Display Presets */}
                    <div className="mb-2.5 border-b border-[#222938]/70 pb-2.5">
                      <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-[#8B949E]">
                        Quick View Presets
                      </div>
                      <div className="grid grid-cols-3 gap-1">
                        {SR_DISPLAY_PRESETS.map((preset) => (
                          <button
                            key={preset.id}
                            type="button"
                            onClick={() => handleApplyPresetLayers(preset.layers)}
                            title={preset.description}
                            className="rounded border border-[#2B3548] bg-[#0B0E14] px-2 py-1 text-[10px] font-medium text-[#C9D1D9] hover:border-[#38BDF8]/60 hover:text-[#38BDF8] cursor-pointer whitespace-nowrap truncate"
                          >
                            {preset.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="space-y-3">
                      {layerGroups.map((group) => (
                        <div key={group.title} className="border-b border-[#222938]/70 pb-2 last:border-b-0 last:pb-0">
                          <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-[#8B949E]">
                            {group.title}
                          </div>
                          <div className="space-y-1">
                            {group.items.map((item) => {
                              const enabled = layers[item.key];
                              return (
                                <button
                                  key={item.key}
                                  type="button"
                                  onClick={() => onToggleLayer(item.key)}
                                  role="switch"
                                  aria-checked={enabled}
                                  className="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left hover:bg-[#1C2331] cursor-pointer"
                                >
                                  <div className="min-w-0">
                                    <div className="text-xs text-[#E6EDF3]">{item.label}</div>
                                    <div className="text-[10px] text-[#8B949E] leading-tight">
                                      {item.hint}
                                    </div>
                                  </div>
                                  <span
                                    className={`ml-2 inline-flex w-10 shrink-0 items-center justify-center rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                                      enabled
                                        ? 'border-[#0ECB81]/50 bg-[#0ECB81]/15 text-[#0ECB81]'
                                        : 'border-[#2B3548] bg-[#0B0E14] text-[#6E7681]'
                                    }`}
                                  >
                                    {enabled ? 'ON' : 'OFF'}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {enabledLayerCount === 0 ? (
                <span className="text-[11px] text-[#6E7681]">
                  Clean candlestick chart (all overlays hidden by default — use Display Settings to toggle)
                </span>
              ) : (
                onSetAllLayers && (
                  <button
                    type="button"
                    onClick={() => onSetAllLayers(false)}
                    className="rounded border border-[#222938] bg-[#0B0E14] px-2 py-1 text-[11px] text-[#8B949E] hover:border-[#38BDF8]/50 hover:text-white cursor-pointer whitespace-nowrap shrink-0"
                  >
                    Hide All ({enabledLayerCount})
                  </button>
                )
              )}
            </>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {simpleMode && (
            <button
              type="button"
              onClick={() => setSimpleAdvancedOpen((v) => !v)}
              className={`mr-1 flex h-7 items-center gap-1 rounded border px-2 text-[11px] whitespace-nowrap shrink-0 cursor-pointer ${
                simpleAdvancedOpen
                  ? 'border-[#38BDF8] bg-[#162032] text-[#38BDF8]'
                  : 'border-[#222938] bg-[#0B0E14] text-[#8B949E] hover:border-[#38BDF8] hover:text-white'
              }`}
            >
              <Layers className="h-3 w-3" />
              <span>{simpleAdvancedOpen ? 'Hide Extra Layers' : 'Advanced Layers'}</span>
            </button>
          )}
          {(!simpleMode || simpleAdvancedOpen) && (
            <div className="mr-1 flex items-center rounded border border-[#222938] bg-[#0B0E14] p-0.5 font-mono text-[10px]">
              {(
                [
                  ['normal', 'LIN'],
                  ['log', 'LOG'],
                  ['percent', '%'],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setPriceScaleMode(mode)}
                  title={`Price scale: ${label}`}
                  className={`rounded px-1.5 py-0.5 whitespace-nowrap shrink-0 cursor-pointer ${
                    priceScaleMode === mode
                      ? 'bg-[#1C2638] text-[#38BDF8]'
                      : 'text-[#8B949E] hover:text-[#E6EDF3]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          <button
            type="button"
            onClick={() => handleZoom(0.72)}
            title="Zoom in"
            aria-label="Zoom in"
            className="flex h-7 w-7 items-center justify-center rounded border border-[#222938] bg-[#0B0E14] text-[#8B949E] hover:border-[#38BDF8] hover:text-white cursor-pointer"
          >
            <ZoomIn className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => handleZoom(1.35)}
            title="Zoom out"
            aria-label="Zoom out"
            className="flex h-7 w-7 items-center justify-center rounded border border-[#222938] bg-[#0B0E14] text-[#8B949E] hover:border-[#38BDF8] hover:text-white cursor-pointer"
          >
            <ZoomOut className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={handleResetView}
            title="Auto-scale & reset chart zoom"
            aria-label="Auto-scale & reset chart zoom"
            className="flex h-7 items-center gap-1 rounded border border-[#222938] bg-[#0B0E14] px-2 text-[11px] text-[#8B949E] hover:border-[#38BDF8] hover:text-white cursor-pointer whitespace-nowrap shrink-0"
          >
            <RotateCcw className="h-3 w-3" />
            <span>Fit</span>
          </button>
        </div>
      </div>

      {/* Left Drawing Rail + Live OHLC + Dynamic S&R Chart Viewport */}
      <div className="flex h-[530px] w-full bg-[#0B0E14]">
        {(!simpleMode || simpleAdvancedOpen) && (
          <ChartDrawingToolbar
            activeTool={drawingCtrl.activeTool}
            onSelectTool={handleSelectDrawingTool}
            magnetEnabled={drawingCtrl.magnetEnabled}
            onToggleMagnet={() => drawingCtrl.setMagnetEnabled((v) => !v)}
            keepDrawingMode={drawingCtrl.keepDrawingMode}
            onToggleKeepDrawing={() => drawingCtrl.setKeepDrawingMode((v) => !v)}
            showDrawings={drawingCtrl.showDrawings}
            onToggleShowDrawings={() => drawingCtrl.setShowDrawings((v) => !v)}
            drawingCount={drawingCtrl.drawings.length}
            canUndo={drawingCtrl.canUndo}
            onUndo={drawingCtrl.undo}
            onClearAll={drawingCtrl.clearAllDrawings}
          />
        )}

        <div className="relative flex-1 min-w-0 h-full select-none bg-[#0B0E14]">
          <div className="pointer-events-none absolute left-3 top-2 z-10 flex flex-wrap items-center gap-x-3 gap-y-1 bg-[#0B0E14]/90 px-2 py-1 font-mono text-[11px] tabular-nums">
            <span className="font-semibold text-[#E6EDF3]">
              {symbol} · {timeframe}
            </span>
            {displayBar && (
              <>
                <span className="text-[#8B949E]">{displayBar.timeStr}</span>
                <span>
                  O <span className="text-[#E6EDF3]">{displayBar.o.toFixed(precision)}</span>
                </span>
                <span>
                  H <span className="text-[#0ECB81]">{displayBar.h.toFixed(precision)}</span>
                </span>
                <span>
                  L <span className="text-[#F6465D]">{displayBar.l.toFixed(precision)}</span>
                </span>
                <span>
                  C <span className="text-[#E6EDF3]">{displayBar.c.toFixed(precision)}</span>
                </span>
                {effectiveLayers.dynamicSr && displayBar.vwap !== undefined && (
                  <>
                    <span className="text-[#38BDF8]">
                      VWAP {displayBar.vwap.toFixed(precision)}
                    </span>
                    {displayBar.avwapHigh !== undefined && (
                      <span className="text-[#FB7185]">
                        AVWAP-H {displayBar.avwapHigh.toFixed(precision)}
                      </span>
                    )}
                    {displayBar.avwapLow !== undefined && (
                      <span className="text-[#34D399]">
                        AVWAP-L {displayBar.avwapLow.toFixed(precision)}
                      </span>
                    )}
                    {displayBar.ema20 !== undefined && (
                      <span className="text-[#0ECB81]">
                        E20 {displayBar.ema20.toFixed(precision)}
                      </span>
                    )}
                    {displayBar.ema50 !== undefined && (
                      <span className="text-[#F59E0B]">
                        E50 {displayBar.ema50.toFixed(precision)}
                      </span>
                    )}
                    {displayBar.ema200 !== undefined && (
                      <span className="text-[#A78BFA]">
                        E200 {displayBar.ema200.toFixed(precision)}
                      </span>
                    )}
                  </>
                )}
              </>
            )}
          </div>

          <DrawingPropertiesBar
            activeTool={drawingCtrl.activeTool}
            hasDraft={drawingCtrl.draftDrawing !== null}
            selectedDrawing={drawingCtrl.selectedDrawing}
            onUpdateDrawing={drawingCtrl.updateDrawing}
            onDeleteDrawing={drawingCtrl.deleteDrawing}
            onEditText={drawingCtrl.openEditSelectedText}
            onCancelTool={() => drawingCtrl.setActiveTool('select')}
          />

          <ChartTextNoteModal
            editor={drawingCtrl.textEditor}
            onCommit={drawingCtrl.commitTextNote}
            onCancel={() => drawingCtrl.setTextEditor(null)}
          />

          {/* Hovered Zone Quick Readout */}
          {hoveredZone && (
            <div className="pointer-events-none absolute bottom-8 left-3 z-10 flex flex-wrap items-center gap-2 border border-[#222938] bg-[#0B0E14]/94 px-2.5 py-1 font-mono text-[11px] tabular-nums">
              {hoveredZone.zoneRole && (
                <span
                  className={`border px-1 py-0 text-[10px] font-bold ${
                    hoveredZone.zoneRole === 'major'
                      ? 'border-[#F59E0B]/60 text-[#F59E0B]'
                      : 'border-[#6E7681]/60 text-[#8B949E]'
                  }`}
                >
                  {hoveredZone.zoneRole.toUpperCase()}
                </span>
              )}
              <span className="font-bold text-[#38BDF8]">
                {simpleMode
                  ? hoveredZone.tier === 'S'
                    ? 'Top'
                    : hoveredZone.tier === 'A'
                      ? 'Strong'
                      : 'Moderate'
                  : `[${hoveredZone.tier}]`}
              </span>
              <span className={hoveredZone.kind === 'support' ? 'text-[#0ECB81]' : 'text-[#F6465D]'}>
                {hoveredZone.kind === 'support' ? 'SUPPORT' : 'RESISTANCE'}
              </span>
              <span className="font-sans text-[#E6EDF3]">{hoveredZone.label}</span>
              <span className="text-[#38BDF8]">
                {simpleMode ? 'Entry' : 'Prox'} {hoveredZone.proximal.toFixed(precision)} ·{' '}
                {simpleMode ? 'Outer' : 'Dist'} {hoveredZone.distal.toFixed(precision)}
              </span>
              <span className="text-[#8B949E]">
                {hoveredZone.freshness} · Held {hoveredZone.holdRatePercent}%
                {!simpleMode
                  ? ` · +${hoveredZone.avgReactionAtr} ATR · ${hoveredZone.sweeps} Swp${
                      hoveredZone.relativeVolumeRatio ? ` · ${hoveredZone.relativeVolumeRatio.toFixed(1)}x Vol` : ''
                    }${
                      hoveredZone.touchMethodSummary
                        ? ` · ${hoveredZone.touchMethodSummary.wickTouches}W/${hoveredZone.touchMethodSummary.bodyTouches}B`
                        : ''
                    }`
                  : ''}
              </span>
            </div>
          )}

          {/* Non-blocking Loading State when switching instrument/timeframe */}
          {(loading || !activeReport) && (
            <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-[#0B0E14]/80 text-xs text-[#8B949E]">
              Loading {symbol} · {timeframe} Institutional Support &amp; Resistance analysis...
            </div>
          )}

          <div ref={containerRef} className="h-full w-full" />
        </div>
      </div>

      {/* Interactive Selected Marker / Trendline / Focused Guide / Focused Setup Inspector */}
      {(selectedMarker || selectedTrendline || focusedGuide || focusedSetup) && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#222938] bg-[#0E131D] px-3 py-1.5 text-[11px]">
          {selectedMarker && (
            <div className="flex flex-wrap items-center gap-2.5">
              <span
                className={`font-mono font-bold ${
                  selectedMarker.kind === 'false_breakout_sweep' ||
                  selectedMarker.kind === 'retest_failed' ||
                  selectedMarker.kind === 'tl_retest_failed'
                    ? 'text-[#F6465D]'
                    : selectedMarker.stage === 'RETEST_CONFIRMED'
                      ? 'text-[#0ECB81]'
                      : selectedMarker.stage === 'BREAKOUT_CONFIRMED'
                        ? 'text-[#F59E0B]'
                        : 'text-[#38BDF8]'
                }`}
              >
                {selectedMarker.direction} · {selectedMarker.kind.replace(/_/g, ' ').toUpperCase()}
              </span>
              <span className="text-[#E6EDF3]">{selectedMarker.detail}</span>
              <span className="font-mono text-[#8B949E] tabular-nums">
                Level {selectedMarker.levelPrice.toFixed(precision)} · {selectedMarker.paConfirmation} · Score {selectedMarker.confluenceScore}%
                {selectedMarker.volumeRatio ? ` · ${selectedMarker.volumeRatio}x vol` : ''}
              </span>
              <button
                type="button"
                onClick={() => setSelectedMarkerId(null)}
                className="text-[#8B949E] hover:text-white cursor-pointer"
                aria-label="Close marker inspector"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {selectedTrendline && (
            <div className="flex flex-wrap items-center gap-2.5">
              <span
                className={`font-mono font-bold ${
                  selectedTrendline.kind === 'bullish_support' ? 'text-[#0ECB81]' : 'text-[#F6465D]'
                }`}
              >
                {selectedTrendline.kind === 'bullish_support' ? 'ASCENDING SUPPORT TL' : 'DESCENDING RESISTANCE TL'}
              </span>
              <span className="font-mono text-[#E6EDF3] tabular-nums">
                Now {selectedTrendline.currentProjectedPrice.toFixed(precision)} · {selectedTrendline.touches} touches · Status: {selectedTrendline.status.toUpperCase()} · Quality {selectedTrendline.qualityScore ?? '—'}%
              </span>
              <button
                type="button"
                onClick={() => setSelectedTrendlineId(null)}
                className="text-[#8B949E] hover:text-white cursor-pointer"
                aria-label="Close trendline inspector"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {focusedSetup && (
            <div className="flex flex-wrap items-center gap-2.5">
              <span
                className={`font-mono font-bold ${
                  focusedSetup.direction === 'BUY' ? 'text-[#0ECB81]' : 'text-[#F6465D]'
                }`}
              >
                FOCUSED SETUP · {focusedSetup.direction}
                {focusedSetup.setupKindLabel ? ` · ${focusedSetup.setupKindLabel}` : ''}
              </span>
              <span className="text-[#E6EDF3]">{focusedSetup.label}</span>
              <span className="font-mono text-[#8B949E] tabular-nums">
                Entry {focusedSetup.entryPrice.toFixed(precision)} · SL {focusedSetup.stopLoss.toFixed(precision)} · TP1 {focusedSetup.tp1.toFixed(precision)} · TP2 {focusedSetup.tp2.toFixed(precision)}
                {focusedSetup.netRiskRewardRatio !== undefined
                  ? ` · Net 1:${focusedSetup.netRiskRewardRatio.toFixed(2)}`
                  : ''}
                {focusedSetup.outcomeLabel ? ` · ${focusedSetup.outcomeLabel}` : ''}
              </span>
              {onClearFocusedSetup && (
                <button
                  type="button"
                  onClick={onClearFocusedSetup}
                  className="border border-[#222938] px-1.5 py-0.5 text-[10px] text-[#8B949E] hover:border-[#38BDF8] hover:text-white cursor-pointer whitespace-nowrap"
                >
                  Clear Setup
                </button>
              )}
            </div>
          )}

          {focusedGuide && (
            <div className="flex items-center gap-2 ml-auto">
              <span className="font-mono text-[#38BDF8] tabular-nums">
                Guide: {focusedGuide.label} @ {focusedGuide.price.toFixed(precision)}
              </span>
              {onClearFocusedGuide && (
                <button
                  type="button"
                  onClick={onClearFocusedGuide}
                  className="border border-[#222938] px-1.5 py-0.5 text-[10px] text-[#8B949E] hover:border-[#38BDF8] hover:text-white cursor-pointer whitespace-nowrap"
                >
                  Clear Guide
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Compact Beginner-Friendly Color Guide (only shown when at least one overlay is visible) */}
      {enabledLayerCount > 0 && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-[#222938] bg-[#0B0E14] px-3 py-1.5 text-[11px] text-[#8B949E]">
          <span className="font-semibold text-[#C9D1D9]">Chart Guide:</span>
          {effectiveLayers.zones && (
            <>
              <span className="inline-flex items-center gap-1.5">
                <span className="inline-block h-2.5 w-2.5 border border-[#0ECB81] bg-[#0ECB81]/25" />
                <span>Green Zone = Support (Buyers)</span>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="inline-block h-2.5 w-2.5 border border-[#F6465D] bg-[#F6465D]/25" />
                <span>Red Zone = Resistance (Sellers)</span>
              </span>
              {!simpleMode && (
                <span className="inline-flex items-center gap-1.5">
                  <span className="inline-block h-2.5 w-2.5 border border-dashed border-[#F59E0B] bg-[#F59E0B]/20" />
                  <span>Amber Dashed = Flipped S/R</span>
                </span>
              )}
            </>
          )}
          {effectiveLayers.trendlines && (
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block h-0.5 w-3 bg-[#0ECB81]" />
              <span>/</span>
              <span className="inline-block h-0.5 w-3 bg-[#F6465D]" />
              <span>Trendlines (Solid = Active · Dashed = Broken)</span>
            </span>
          )}
          {effectiveLayers.breakoutRetestMarkers && (
            <>
              <span className="inline-flex items-center gap-1.5">
                <span className="inline-block h-2 w-2 rounded-full bg-[#38BDF8]" />
                <span>Blue = Approaching Level</span>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="inline-block h-2 w-2 rounded-full bg-[#F59E0B]" />
                <span>Amber = Breakout (Wait Retest)</span>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="inline-block h-2 w-2 rounded-full bg-[#0ECB81]" />
                <span>Green = Retest / Bounce Confirmed</span>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="inline-block h-2 w-2 rounded-full bg-[#EF4444]" />
                <span>Red = Fakeout Sweep</span>
              </span>
            </>
          )}
          {effectiveLayers.setupLevels && (
            <span className="inline-flex items-center gap-1.5">
              <span className="text-[#0ECB81]">Entry</span> /{' '}
              <span className="text-[#FCA5A5]">Stop Loss</span> /{' '}
              <span className="text-[#7DD3FC]">Targets 1 &amp; 2</span>
            </span>
          )}
        </div>
      )}
    </div>
  );
}
