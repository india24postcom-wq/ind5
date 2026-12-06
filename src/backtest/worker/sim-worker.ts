import { parentPort } from 'node:worker_threads';
import type {
  BacktestConfig,
  BacktestRunResult,
  BacktestStrategyId,
  Candle,
  DiscoveryMarketCoverage,
  DiscoveryScanConfig,
  InstrumentSymbol,
  MarketRegimeType,
  TechnicalSettings,
  Timeframe,
} from '../../shared/types/index.ts';
import { runMultiStrategyBacktest } from '../engine.ts';
import {
  selectDiscoveryStrategies,
  simulateSeriesForDiscovery,
} from '../discovery/engine.ts';
import { buildRegimeDistribution } from '../discovery/regime.ts';
import type { CompactTradeTuple } from '../simulator/index.ts';

export interface WorkerDiscoverySeriesRequest {
  taskId: string;
  kind: 'discovery_series';
  symbol: InstrumentSymbol;
  timeframe: Timeframe;
  htfTimeframe: Timeframe;
  execCandles: Candle[];
  htfCandles: Candle[];
  dailyCandles: Candle[];
  providerName: string;
  config: DiscoveryScanConfig;
  technicalSettings?: TechnicalSettings;
}

export interface WorkerDiscoverySeriesResponse {
  taskId: string;
  kind: 'discovery_series';
  ok: true;
  symbol: InstrumentSymbol;
  timeframe: Timeframe;
  htfTimeframe: Timeframe;
  startTime: number;
  isEndTime: number;
  oosEndTime: number;
  regimeByTime: Record<string, MarketRegimeType>;
  regimeDistribution: Record<MarketRegimeType, number>;
  coverage: DiscoveryMarketCoverage;
  tradesByStrategy: Record<BacktestStrategyId, CompactTradeTuple[]>;
}

export interface WorkerBacktestRequest {
  taskId: string;
  kind: 'single_backtest';
  config: BacktestConfig;
  execCandles: Candle[];
  htfCandles: Candle[];
  dailyCandles: Candle[];
  providerName: string;
  technicalSettings?: TechnicalSettings;
}

export interface WorkerBacktestResponse {
  taskId: string;
  kind: 'single_backtest';
  ok: true;
  result: BacktestRunResult;
}

export interface WorkerErrorResponse {
  taskId: string;
  kind: 'discovery_series' | 'single_backtest';
  ok: false;
  error: string;
}

export type WorkerRequest = WorkerDiscoverySeriesRequest | WorkerBacktestRequest;
export type WorkerResponse =
  | WorkerDiscoverySeriesResponse
  | WorkerBacktestResponse
  | WorkerErrorResponse;

if (parentPort) {
  const port = parentPort;
  port.on('message', async (msg: WorkerRequest) => {
    try {
      if (msg.kind === 'discovery_series') {
        const strategies = selectDiscoveryStrategies(
          msg.config.strategyScope,
          msg.config.categories
        );
        const simOut = await simulateSeriesForDiscovery({
          symbol: msg.symbol,
          timeframe: msg.timeframe,
          htfTimeframe: msg.htfTimeframe,
          execCandlesRaw: msg.execCandles,
          htfCandlesRaw: msg.htfCandles,
          dailyCandlesRaw: msg.dailyCandles,
          providerName: msg.providerName,
          strategies,
          config: msg.config,
          technicalSettings: msg.technicalSettings,
          includeFullResults: false,
        });

        const regimeDist = buildRegimeDistribution(
          simOut.regimeFeatures,
          simOut.warmupBars,
          simOut.execCandles.length - 2
        );

        const regimeByTimeObj: Record<string, MarketRegimeType> = {};
        for (const [k, v] of simOut.regimeByTime.entries()) {
          regimeByTimeObj[String(k)] = v;
        }

        const tradesObj: Record<BacktestStrategyId, CompactTradeTuple[]> = {};
        if (simOut.compactTradesByStrategy) {
          for (const [sid, list] of simOut.compactTradesByStrategy.entries()) {
            if (list.length > 0) {
              tradesObj[sid] = list;
            }
          }
        } else {
          for (const [sid, list] of simOut.tradesByStrategy.entries()) {
            if (list.length > 0) {
              tradesObj[sid] = list.map((t) => [
                t.signalTime,
                t.entryTime,
                t.exitTime,
                t.barsHeld,
                t.realizedR,
              ]);
            }
          }
        }

        const coverage: DiscoveryMarketCoverage = {
          symbol: msg.symbol,
          timeframe: msg.timeframe,
          htfTimeframe: msg.htfTimeframe,
          totalBars: simOut.execCandles.length,
          evaluatedBars: simOut.evaluatedBars,
          isBars: simOut.isEndIndex - simOut.warmupBars,
          oosBars: simOut.oosEndIndex - simOut.isEndIndex,
          holdoutBars: simOut.execCandles.length - 1 - simOut.oosEndIndex,
          startTime: simOut.startTime,
          isEndTime: simOut.isEndTime,
          oosEndTime: simOut.oosEndTime,
          endTime: simOut.endTime,
          provider: msg.providerName,
          regimeDistribution: regimeDist,
        };

        const resp: WorkerDiscoverySeriesResponse = {
          taskId: msg.taskId,
          kind: 'discovery_series',
          ok: true,
          symbol: msg.symbol,
          timeframe: msg.timeframe,
          htfTimeframe: msg.htfTimeframe,
          startTime: simOut.startTime,
          isEndTime: simOut.isEndTime,
          oosEndTime: simOut.oosEndTime,
          regimeByTime: regimeByTimeObj,
          regimeDistribution: regimeDist,
          coverage,
          tradesByStrategy: tradesObj,
        };
        port.postMessage(resp);
        return;
      }

      if (msg.kind === 'single_backtest') {
        const result = runMultiStrategyBacktest({
          config: msg.config,
          execCandles: msg.execCandles,
          htfCandles: msg.htfCandles,
          dailyCandles: msg.dailyCandles,
          providerName: msg.providerName,
          technicalSettings: msg.technicalSettings,
        });
        const resp: WorkerBacktestResponse = {
          taskId: msg.taskId,
          kind: 'single_backtest',
          ok: true,
          result,
        };
        port.postMessage(resp);
      }
    } catch (err) {
      const resp: WorkerErrorResponse = {
        taskId: msg.taskId,
        kind: msg.kind,
        ok: false,
        error: err instanceof Error ? err.message : 'Worker simulation failed',
      };
      port.postMessage(resp);
    }
  });
}
