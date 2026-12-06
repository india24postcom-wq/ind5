import os from 'node:os';
import { Worker } from 'node:worker_threads';
import type {
  WorkerBacktestRequest,
  WorkerBacktestResponse,
  WorkerDiscoverySeriesRequest,
  WorkerDiscoverySeriesResponse,
  WorkerRequest,
  WorkerResponse,
} from './sim-worker.ts';

interface PendingTask {
  request: WorkerRequest;
  resolve: (value: WorkerResponse) => void;
  reject: (reason: Error) => void;
}

interface PoolWorkerSlot {
  worker: Worker;
  busy: boolean;
  currentTaskId: string | null;
}

/**
 * Bounded multi-core worker_threads pool so CPU-heavy 3,400+ strategy
 * Discovery & Backtest simulations never block the live Node.js server thread.
 */
export class SimulationWorkerPool {
  public readonly maxWorkers: number;
  private readonly workerUrl: URL;
  private readonly slots: PoolWorkerSlot[] = [];
  private readonly queue: PendingTask[] = [];
  private readonly inFlight = new Map<string, PendingTask>();
  private closed = false;
  private seq = 0;

  constructor(maxWorkers?: number) {
    const cpus = Math.max(1, os.cpus().length);
    this.maxWorkers = Math.max(1, maxWorkers ?? Math.min(5, Math.max(1, cpus - 2)));
    this.workerUrl = new URL('./sim-worker.ts', import.meta.url);
  }

  private spawnSlot(): PoolWorkerSlot {
    const worker = new Worker(this.workerUrl);
    const slot: PoolWorkerSlot = {
      worker,
      busy: false,
      currentTaskId: null,
    };

    worker.on('message', (msg: WorkerResponse) => {
      const task = this.inFlight.get(msg.taskId);
      if (task) {
        this.inFlight.delete(msg.taskId);
      }
      slot.busy = false;
      slot.currentTaskId = null;

      if (task) {
        if (msg.ok) {
          task.resolve(msg);
        } else {
          task.reject(new Error(msg.error || 'Worker task failed'));
        }
      }
      this.pumpQueue();
    });

    const handleFailure = (reason: string) => {
      const idx = this.slots.indexOf(slot);
      if (idx !== -1) {
        this.slots.splice(idx, 1);
      }
      if (slot.currentTaskId) {
        const task = this.inFlight.get(slot.currentTaskId);
        if (task) {
          this.inFlight.delete(slot.currentTaskId);
          task.reject(new Error(reason));
        }
      }
      slot.busy = false;
      slot.currentTaskId = null;
      this.pumpQueue();
    };

    worker.on('error', (err) => {
      handleFailure(err instanceof Error ? err.message : 'Simulation worker error');
    });

    worker.on('exit', (code) => {
      if (!this.closed && (code !== 0 || slot.currentTaskId !== null)) {
        handleFailure(`Simulation worker exited unexpectedly (code ${code})`);
      }
    });

    this.slots.push(slot);
    return slot;
  }

  private pumpQueue(): void {
    if (this.closed) return;
    while (this.queue.length > 0) {
      let idleSlot = this.slots.find((s) => !s.busy);
      if (!idleSlot && this.slots.length < this.maxWorkers) {
        idleSlot = this.spawnSlot();
      }
      if (!idleSlot) break;

      const next = this.queue.shift()!;
      idleSlot.busy = true;
      idleSlot.currentTaskId = next.request.taskId;
      this.inFlight.set(next.request.taskId, next);
      try {
        idleSlot.worker.postMessage(next.request);
      } catch (err) {
        this.inFlight.delete(next.request.taskId);
        idleSlot.busy = false;
        idleSlot.currentTaskId = null;
        next.reject(err instanceof Error ? err : new Error('Failed to post message to worker'));
      }
    }
  }

  private submit<T extends WorkerResponse>(request: WorkerRequest): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error('SimulationWorkerPool is closed'));
    }
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        request,
        resolve: resolve as (value: WorkerResponse) => void,
        reject,
      });
      this.pumpQueue();
    });
  }

  public async runDiscoverySeries(
    params: Omit<WorkerDiscoverySeriesRequest, 'taskId' | 'kind'>
  ): Promise<WorkerDiscoverySeriesResponse> {
    this.seq += 1;
    return this.submit<WorkerDiscoverySeriesResponse>({
      ...params,
      taskId: `disc-task-${this.seq}`,
      kind: 'discovery_series',
    });
  }

  public async runSingleBacktest(
    params: Omit<WorkerBacktestRequest, 'taskId' | 'kind'>
  ): Promise<WorkerBacktestResponse> {
    this.seq += 1;
    return this.submit<WorkerBacktestResponse>({
      ...params,
      taskId: `bt-task-${this.seq}`,
      kind: 'single_backtest',
    });
  }

  public async shutdown(): Promise<void> {
    this.closed = true;
    while (this.queue.length > 0) {
      const task = this.queue.shift()!;
      task.reject(new Error('SimulationWorkerPool shut down'));
    }
    for (const [id, task] of this.inFlight.entries()) {
      this.inFlight.delete(id);
      task.reject(new Error('SimulationWorkerPool shut down'));
    }
    const terminations = this.slots.map((s) => s.worker.terminate().catch(() => 0));
    this.slots.length = 0;
    await Promise.all(terminations);
  }
}
