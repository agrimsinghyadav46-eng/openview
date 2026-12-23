import { getCacheBus, type CacheBus } from '../cache/redisBus.js';
import { getDb, type AppDb } from '../db/client.js';
import type { BrokerAdapterFactory } from '../execution/brokerAdapters.js';
import { reconcileBrokerOrders, type ReconcileResult } from '../execution/executionService.js';
import { logger } from '../middleware/logger.js';

const DEFAULT_INTERVAL_MS = 30_000;

export interface ReconciliationWorkerOptions {
  db?: AppDb;
  cacheBus?: CacheBus;
  /** Sweep interval (RECONCILIATION_INTERVAL_MS, default 30s). 0 disables the timer. */
  intervalMs?: number;
  /** Master switch (RECONCILIATION_ENABLED, default true). */
  enabled?: boolean;
  brokerAdapterFactory?: BrokerAdapterFactory;
}

export interface ReconciliationWorkerHealth {
  running: boolean;
  sweepsCompleted: number;
  lastSweepAt: string | null;
  lastResult: ReconcileResult | null;
  lastError: string | null;
}

/**
 * Periodically syncs remote order state for non-paper accounts (Alpaca, Binance, IBKR) into
 * orders / fills / positions / ledger_entries / order_audit_logs. Paper accounts are never touched.
 */
export class ReconciliationWorker {
  private readonly db: AppDb;
  private readonly cacheBus: CacheBus;
  private readonly intervalMs: number;
  private readonly enabled: boolean;
  private readonly brokerAdapterFactory?: BrokerAdapterFactory;
  private timer: ReturnType<typeof setInterval> | null = null;
  private sweeping: Promise<ReconcileResult> | null = null;
  private running = false;
  private sweepsCompleted = 0;
  private lastSweepAt: number | null = null;
  private lastResult: ReconcileResult | null = null;
  private lastError: string | null = null;

  constructor(options: ReconciliationWorkerOptions = {}) {
    this.db = options.db ?? getDb();
    this.cacheBus = options.cacheBus ?? getCacheBus();
    const envInterval = Number(process.env.RECONCILIATION_INTERVAL_MS);
    this.intervalMs =
      options.intervalMs ?? (Number.isFinite(envInterval) && envInterval >= 0 && process.env.RECONCILIATION_INTERVAL_MS?.trim() ? envInterval : DEFAULT_INTERVAL_MS);
    this.enabled =
      options.enabled ?? (process.env.RECONCILIATION_ENABLED ?? 'true').trim().toLowerCase() !== 'false';
    this.brokerAdapterFactory = options.brokerAdapterFactory;
  }

  async start(): Promise<void> {
    if (this.running || !this.enabled) return;
    this.running = true;
    if (this.intervalMs > 0) {
      this.timer = setInterval(() => void this.runSweepSafe(), this.intervalMs);
      this.timer.unref?.();
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.sweeping?.catch(() => undefined);
  }

  getHealth(): ReconciliationWorkerHealth {
    return {
      running: this.running,
      sweepsCompleted: this.sweepsCompleted,
      lastSweepAt: this.lastSweepAt ? new Date(this.lastSweepAt).toISOString() : null,
      lastResult: this.lastResult,
      lastError: this.lastError,
    };
  }

  private async runSweepSafe(): Promise<void> {
    try {
      await this.sweep();
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      logger.error({ err }, 'ReconciliationWorker sweep error');
    }
  }

  /** Runs one reconciliation pass (also callable from tests). Overlapping calls share one pass. */
  sweep(): Promise<ReconcileResult> {
    if (this.sweeping) return this.sweeping;
    const p = reconcileBrokerOrders({
      db: this.db,
      cacheBus: this.cacheBus,
      brokerAdapterFactory: this.brokerAdapterFactory,
    })
      .then((result) => {
        this.sweepsCompleted += 1;
        this.lastSweepAt = Date.now();
        this.lastResult = result;
        this.lastError = result.errors.length > 0 ? result.errors[0] : null;
        if (result.fillsApplied || result.cancelled || result.rejected || result.opened) {
          logger.info(result, 'ReconciliationWorker synced broker order state');
        }
        return result;
      })
      .finally(() => {
        this.sweeping = null;
      });
    this.sweeping = p;
    return p;
  }
}
