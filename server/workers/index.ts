import { getCacheBus, type CacheBus } from '../cache/redisBus.js';
import { getDb, type AppDb } from '../db/client.js';
import { logger } from '../middleware/logger.js';
import {
  AlertWorker,
  type AlertWorkerHealth,
  type AlertWorkerOptions,
} from './alertWorker.js';
import {
  ForwardTestWorker,
  type ForwardTestWorkerHealth,
  type ForwardTestWorkerOptions,
} from './forwardTestWorker.js';

import {
  RetentionWorker,
  type RetentionWorkerHealth,
  type RetentionWorkerOptions,
} from './retentionWorker.js';

import {
  ReconciliationWorker,
  type ReconciliationWorkerHealth,
  type ReconciliationWorkerOptions,
} from './reconciliationWorker.js';

export {
  ReconciliationWorker,
  type ReconciliationWorkerHealth,
  type ReconciliationWorkerOptions,
} from './reconciliationWorker.js';

export {
  RetentionWorker,
  loadRetentionConfig,
  type RetentionConfig,
  type RetentionSweepResult,
  type RetentionWorkerHealth,
  type RetentionWorkerOptions,
} from './retentionWorker.js';

export {
  AlertWorker,
  ALERT_LOCK_KEY_PREFIX,
  USER_NOTIFICATIONS_CHANNEL_PREFIX,
  alertDedupLockKey,
  userNotificationsChannel,
  type AlertTriggerResult,
  type AlertWorkerHealth,
  type AlertWorkerOptions,
  type ChannelDeliveryResult,
  type ChannelDeliveryStatus,
  type FetchLike,
  type UserNotificationEvent,
} from './alertWorker.js';

export {
  ForwardTestWorker,
  buildBotIdempotencyKey,
  type BotEvaluationOutcome,
  type ForwardTestWorkerHealth,
  type ForwardTestWorkerOptions,
} from './forwardTestWorker.js';

export interface StartBackgroundWorkersOptions {
  db?: AppDb;
  cacheBus?: CacheBus;
  alertWorker?: Omit<AlertWorkerOptions, 'db' | 'cacheBus'>;
  forwardTestWorker?: Omit<ForwardTestWorkerOptions, 'db' | 'cacheBus'>;
  retentionWorker?: Omit<RetentionWorkerOptions, 'db'>;
  reconciliationWorker?: Omit<ReconciliationWorkerOptions, 'db' | 'cacheBus'>;
}

export interface BackgroundWorkersHandle {
  alertWorker: AlertWorker;
  forwardTestWorker: ForwardTestWorker;
  retentionWorker: RetentionWorker;
  reconciliationWorker: ReconciliationWorker;
  stop: () => Promise<void>;
  getHealth: () => BackgroundWorkersHealth;
}

export interface BackgroundWorkersHealth {
  running: boolean;
  startedAt: string | null;
  alertWorker: AlertWorkerHealth;
  forwardTestWorker: ForwardTestWorkerHealth;
  retentionWorker: RetentionWorkerHealth;
  reconciliationWorker: ReconciliationWorkerHealth;
}

let activeAlertWorker: AlertWorker | null = null;
let activeForwardTestWorker: ForwardTestWorker | null = null;
let activeRetentionWorker: RetentionWorker | null = null;
let activeReconciliationWorker: ReconciliationWorker | null = null;
let workersStartedAt: string | null = null;

/**
 * Starts the 24/7 server-side AlertWorker and ForwardTestWorker.
 * Runs completely independently of open browser tabs over PostgreSQL + CacheBus.
 */
export async function startBackgroundWorkers(
  options?: StartBackgroundWorkersOptions,
): Promise<BackgroundWorkersHandle> {
  if (activeAlertWorker || activeForwardTestWorker || activeRetentionWorker || activeReconciliationWorker) {
    await stopBackgroundWorkers();
  }

  const db = options?.db ?? getDb();
  const cacheBus = options?.cacheBus ?? getCacheBus();

  const alertWorker = new AlertWorker({
    ...options?.alertWorker,
    db,
    cacheBus,
  });
  const forwardTestWorker = new ForwardTestWorker({
    ...options?.forwardTestWorker,
    db,
    cacheBus,
  });

  const retentionWorker = new RetentionWorker({ ...options?.retentionWorker, db });

  const reconciliationWorker = new ReconciliationWorker({ ...options?.reconciliationWorker, db, cacheBus });

  await Promise.all([
    alertWorker.start(),
    forwardTestWorker.start(),
    retentionWorker.start(),
    reconciliationWorker.start(),
  ]);

  activeAlertWorker = alertWorker;
  activeForwardTestWorker = forwardTestWorker;
  activeRetentionWorker = retentionWorker;
  activeReconciliationWorker = reconciliationWorker;
  workersStartedAt = new Date().toISOString();

  logger.info(
    { startedAt: workersStartedAt },
    '24/7 background workers (AlertWorker + ForwardTestWorker) started',
  );

  return {
    alertWorker,
    forwardTestWorker,
    retentionWorker,
    reconciliationWorker,
    stop: stopBackgroundWorkers,
    getHealth: getWorkersHealth,
  };
}

/**
 * Gracefully stops active background workers, unsubscribing from CacheBus
 * and draining in-flight tick/sweep evaluations.
 */
export async function stopBackgroundWorkers(): Promise<void> {
  const alertW = activeAlertWorker;
  const fwdW = activeForwardTestWorker;
  const retW = activeRetentionWorker;
  const recW = activeReconciliationWorker;
  activeAlertWorker = null;
  activeForwardTestWorker = null;
  activeRetentionWorker = null;
  activeReconciliationWorker = null;
  workersStartedAt = null;

  await Promise.allSettled([
    alertW ? alertW.stop() : Promise.resolve(),
    fwdW ? fwdW.stop() : Promise.resolve(),
    retW ? retW.stop() : Promise.resolve(),
    recW ? recW.stop() : Promise.resolve(),
  ]);

  if (alertW || fwdW || retW || recW) {
    logger.info('24/7 background workers stopped cleanly');
  }
}

/**
 * Returns live operational health metrics for both 24/7 server-side workers.
 */
export function getWorkersHealth(): BackgroundWorkersHealth {
  const alertHealth: AlertWorkerHealth = activeAlertWorker
    ? activeAlertWorker.getHealth()
    : {
        running: false,
        subscribed: false,
        ticksProcessed: 0,
        alertsTriggered: 0,
        sweepsCompleted: 0,
        lastTickAt: null,
        lastSweepAt: null,
        lastError: null,
      };

  const forwardHealth: ForwardTestWorkerHealth = activeForwardTestWorker
    ? activeForwardTestWorker.getHealth()
    : {
        running: false,
        subscribed: false,
        ticksProcessed: 0,
        pendingOrdersTriggered: 0,
        botSweepsCompleted: 0,
        botsEvaluated: 0,
        botOrdersSubmitted: 0,
        lastTickAt: null,
        lastBotSweepAt: null,
        lastError: null,
      };

  const retentionHealth: RetentionWorkerHealth = activeRetentionWorker
    ? activeRetentionWorker.getHealth()
    : { running: false, sweepsCompleted: 0, lastSweepAt: null, lastResult: null, lastError: null };

  const reconciliationHealth: ReconciliationWorkerHealth = activeReconciliationWorker
    ? activeReconciliationWorker.getHealth()
    : { running: false, sweepsCompleted: 0, lastSweepAt: null, lastResult: null, lastError: null };

  return {
    running: alertHealth.running || forwardHealth.running,
    startedAt: workersStartedAt,
    alertWorker: alertHealth,
    forwardTestWorker: forwardHealth,
    retentionWorker: retentionHealth,
    reconciliationWorker: reconciliationHealth,
  };
}
