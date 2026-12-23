import { and, desc, inArray, isNotNull, lt, notInArray, or } from 'drizzle-orm';
import { getDb, type AppDb } from '../db/client.js';
import { alertEvents, heatmapSnapshots, sessions } from '../db/schema.js';
import { logger } from '../middleware/logger.js';

const DAY_MS = 86_400_000;
const DELETE_BATCH = 5_000;
/** AlertWorker reads the 3 newest heatmap snapshots; they are never purged. */
const HEATMAP_KEEP_NEWEST = 3;

export interface RetentionConfig {
  /** Master switch (RETENTION_ENABLED, default true). */
  enabled: boolean;
  /** Sweep interval in ms (RETENTION_INTERVAL_MS, default 1h). 0 disables the timer. */
  intervalMs: number;
  /** Days an expired or revoked session row is kept before purge (RETENTION_SESSIONS_GRACE_DAYS, default 7). */
  sessionsGraceDays: number;
  /** Days of heatmap snapshots kept (RETENTION_HEATMAP_DAYS, default 7). */
  heatmapDays: number;
  /** Days of alert_events kept (RETENTION_ALERT_EVENTS_DAYS, default 90). 0 keeps them forever. */
  alertEventsDays: number;
}

function envNumber(raw: string | undefined, fallback: number, min = 0): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

export function loadRetentionConfig(env: NodeJS.ProcessEnv = process.env): RetentionConfig {
  return {
    enabled: (env.RETENTION_ENABLED ?? 'true').trim().toLowerCase() !== 'false',
    intervalMs: envNumber(env.RETENTION_INTERVAL_MS, 3_600_000),
    sessionsGraceDays: envNumber(env.RETENTION_SESSIONS_GRACE_DAYS, 7),
    heatmapDays: envNumber(env.RETENTION_HEATMAP_DAYS, 7, 0.01),
    alertEventsDays: envNumber(env.RETENTION_ALERT_EVENTS_DAYS, 90),
  };
}

export interface RetentionWorkerOptions extends Partial<RetentionConfig> {
  db?: AppDb;
  nowFn?: () => number;
}

export interface RetentionSweepResult {
  sessionsDeleted: number;
  heatmapSnapshotsDeleted: number;
  alertEventsDeleted: number;
}

export interface RetentionWorkerHealth {
  running: boolean;
  sweepsCompleted: number;
  lastSweepAt: string | null;
  lastResult: RetentionSweepResult | null;
  lastError: string | null;
}

export class RetentionWorker {
  private readonly db: AppDb;
  private readonly config: RetentionConfig;
  private readonly nowFn: () => number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private sweeping: Promise<RetentionSweepResult> | null = null;
  private running = false;
  private sweepsCompleted = 0;
  private lastSweepAt: number | null = null;
  private lastResult: RetentionSweepResult | null = null;
  private lastError: string | null = null;

  constructor(options: RetentionWorkerOptions = {}) {
    const env = loadRetentionConfig();
    this.db = options.db ?? getDb();
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.config = {
      enabled: options.enabled ?? env.enabled,
      intervalMs: options.intervalMs ?? env.intervalMs,
      sessionsGraceDays: options.sessionsGraceDays ?? env.sessionsGraceDays,
      heatmapDays: options.heatmapDays ?? env.heatmapDays,
      alertEventsDays: options.alertEventsDays ?? env.alertEventsDays,
    };
  }

  async start(): Promise<void> {
    if (this.running || !this.config.enabled) return;
    this.running = true;
    // First sweep runs in the background so server boot is never delayed.
    void this.runSweepSafe();
    if (this.config.intervalMs > 0) {
      this.timer = setInterval(() => void this.runSweepSafe(), this.config.intervalMs);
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

  getHealth(): RetentionWorkerHealth {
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
      logger.error({ err }, 'RetentionWorker sweep error');
    }
  }

  /** Runs one retention pass (also callable directly, e.g. from tests). Overlapping calls share one pass. */
  sweep(): Promise<RetentionSweepResult> {
    if (this.sweeping) return this.sweeping;
    const p = this.doSweep().finally(() => {
      this.sweeping = null;
    });
    this.sweeping = p;
    return p;
  }

  private async doSweep(): Promise<RetentionSweepResult> {
    const now = this.nowFn();
    const result: RetentionSweepResult = {
      sessionsDeleted: await this.purgeSessions(new Date(now - this.config.sessionsGraceDays * DAY_MS)),
      heatmapSnapshotsDeleted: await this.purgeHeatmap(new Date(now - this.config.heatmapDays * DAY_MS)),
      alertEventsDeleted:
        this.config.alertEventsDays > 0
          ? await this.purgeAlertEvents(new Date(now - this.config.alertEventsDays * DAY_MS))
          : 0,
    };
    this.sweepsCompleted += 1;
    this.lastSweepAt = now;
    this.lastResult = result;
    this.lastError = null;
    if (result.sessionsDeleted || result.heatmapSnapshotsDeleted || result.alertEventsDeleted) {
      logger.info(result, 'RetentionWorker purged expired rows');
    }
    return result;
  }

  private async purgeSessions(cutoff: Date): Promise<number> {
    const stale = or(
      lt(sessions.expiresAt, cutoff),
      lt(sessions.absoluteExpiresAt, cutoff),
      and(isNotNull(sessions.revokedAt), lt(sessions.revokedAt, cutoff)),
    );
    let total = 0;
    for (;;) {
      const rows = await this.db
        .delete(sessions)
        .where(inArray(sessions.id, this.db.select({ id: sessions.id }).from(sessions).where(stale).limit(DELETE_BATCH)))
        .returning({ id: sessions.id });
      total += rows.length;
      if (rows.length < DELETE_BATCH) return total;
    }
  }

  private async purgeHeatmap(cutoff: Date): Promise<number> {
    const newest = this.db
      .select({ id: heatmapSnapshots.id })
      .from(heatmapSnapshots)
      .orderBy(desc(heatmapSnapshots.capturedAt))
      .limit(HEATMAP_KEEP_NEWEST);
    const stale = and(lt(heatmapSnapshots.capturedAt, cutoff), notInArray(heatmapSnapshots.id, newest));
    let total = 0;
    for (;;) {
      const rows = await this.db
        .delete(heatmapSnapshots)
        .where(
          inArray(
            heatmapSnapshots.id,
            this.db.select({ id: heatmapSnapshots.id }).from(heatmapSnapshots).where(stale).limit(DELETE_BATCH),
          ),
        )
        .returning({ id: heatmapSnapshots.id });
      total += rows.length;
      if (rows.length < DELETE_BATCH) return total;
    }
  }

  private async purgeAlertEvents(cutoff: Date): Promise<number> {
    let total = 0;
    for (;;) {
      const rows = await this.db
        .delete(alertEvents)
        .where(
          inArray(
            alertEvents.id,
            this.db.select({ id: alertEvents.id }).from(alertEvents).where(lt(alertEvents.createdAt, cutoff)).limit(DELETE_BATCH),
          ),
        )
        .returning({ id: alertEvents.id });
      total += rows.length;
      if (rows.length < DELETE_BATCH) return total;
    }
  }
}
