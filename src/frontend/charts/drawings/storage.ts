import { useCallback, useEffect, useState } from 'react';
import type { InstrumentSymbol } from '../../../shared/types/index.ts';
import type { ChartDrawing } from './types.ts';

const STORAGE_PREFIX = 'terminal:manual_drawings:v1:';
const SYNC_EVENT = 'terminal:manual_drawings_updated';

function readDrawingsFromStorage(symbol: InstrumentSymbol): ChartDrawing[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${symbol}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ChartDrawing[]) : [];
  } catch {
    return [];
  }
}

function writeDrawingsToStorage(symbol: InstrumentSymbol, drawings: ChartDrawing[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(`${STORAGE_PREFIX}${symbol}`, JSON.stringify(drawings));
    window.dispatchEvent(new CustomEvent(SYNC_EVENT, { detail: { symbol } }));
  } catch {
    // Ignore storage quota errors
  }
}

export function useChartDrawings(symbol: InstrumentSymbol) {
  const [drawings, setDrawings] = useState<ChartDrawing[]>(() => readDrawingsFromStorage(symbol));
  const [history, setHistory] = useState<ChartDrawing[][]>([]);

  useEffect(() => {
    setDrawings(readDrawingsFromStorage(symbol));
    setHistory([]);
  }, [symbol]);

  useEffect(() => {
    const onSync = (ev: Event) => {
      const detail = (ev as CustomEvent<{ symbol?: InstrumentSymbol }>).detail;
      if (!detail || detail.symbol === symbol) {
        setDrawings(readDrawingsFromStorage(symbol));
      }
    };
    window.addEventListener(SYNC_EVENT, onSync);
    return () => window.removeEventListener(SYNC_EVENT, onSync);
  }, [symbol]);

  const commitDrawings = useCallback(
    (updater: (prev: ChartDrawing[]) => ChartDrawing[], pushHistory = true) => {
      setDrawings((prev) => {
        const next = updater(prev);
        if (pushHistory) {
          setHistory((h) => [...h.slice(-24), prev]);
        }
        writeDrawingsToStorage(symbol, next);
        return next;
      });
    },
    [symbol]
  );

  const addDrawing = useCallback(
    (drawing: ChartDrawing) => {
      commitDrawings((prev) => [...prev, drawing], true);
    },
    [commitDrawings]
  );

  const updateDrawing = useCallback(
    (id: string, patch: Partial<ChartDrawing>, pushHistory = true) => {
      commitDrawings(
        (prev) => prev.map((d) => (d.id === id ? { ...d, ...patch } : d)),
        pushHistory
      );
    },
    [commitDrawings]
  );

  const replaceDrawingPointsNoHistory = useCallback(
    (id: string, points: ChartDrawing['points']) => {
      commitDrawings(
        (prev) => prev.map((d) => (d.id === id ? { ...d, points } : d)),
        false
      );
    },
    [commitDrawings]
  );

  const snapshotHistoryBeforeDrag = useCallback(() => {
    setHistory((h) => [...h.slice(-24), drawings]);
  }, [drawings]);

  const deleteDrawing = useCallback(
    (id: string) => {
      commitDrawings((prev) => prev.filter((d) => d.id !== id), true);
    },
    [commitDrawings]
  );

  const clearAllDrawings = useCallback(() => {
    commitDrawings(() => [], true);
  }, [commitDrawings]);

  const undo = useCallback(() => {
    setHistory((h) => {
      if (h.length === 0) return h;
      const previous = h[h.length - 1];
      setDrawings(previous);
      writeDrawingsToStorage(symbol, previous);
      return h.slice(0, -1);
    });
  }, [symbol]);

  return {
    drawings,
    canUndo: history.length > 0,
    addDrawing,
    updateDrawing,
    replaceDrawingPointsNoHistory,
    snapshotHistoryBeforeDrag,
    deleteDrawing,
    clearAllDrawings,
    undo,
  };
}
