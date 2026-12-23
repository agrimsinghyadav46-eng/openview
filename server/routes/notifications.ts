import { sseConnections } from '../observability/metrics.js';
import { desc, eq } from 'drizzle-orm';
import { Router, type NextFunction, type Response } from 'express';
import { z } from 'zod';
import { userNotificationsChannel } from '../../shared/executionTypes.js';
import { getCacheBus, type CacheBus } from '../cache/redisBus.js';
import { alertEvents, orderAuditLogs, orders } from '../db/schema.js';
import {
  getRequestDb,
  requireAuth,
  type AuthenticatedRequest,
} from '../middleware/auth.js';
import type { UserNotificationEvent } from '../workers/alertWorker.js';
import { getWorkersHealth } from '../workers/index.js';

export const notificationsRouter = Router();

// Every notification route requires an authenticated session
notificationsRouter.use(requireAuth);

const MAX_CONCURRENT_NOTIFICATION_STREAMS_PER_USER = 8;
const SSE_HEARTBEAT_INTERVAL_MS = 15_000;

interface ActiveNotificationStreamHandle {
  userId: string;
  close: () => void;
}

const activeNotificationStreams = new Map<string, Set<ActiveNotificationStreamHandle>>();

export function closeUserNotificationStreams(userId: string): void {
  const handles = activeNotificationStreams.get(userId);
  if (!handles) return;
  for (const handle of Array.from(handles)) {
    handle.close();
  }
  activeNotificationStreams.delete(userId);
}

export function closeAllTrackedNotificationStreams(): void {
  for (const userId of Array.from(activeNotificationStreams.keys())) {
    closeUserNotificationStreams(userId);
  }
}

export function getActiveNotificationStreamCount(userId: string): number {
  return activeNotificationStreams.get(userId)?.size ?? 0;
}

function getRequestCacheBus(req: AuthenticatedRequest): CacheBus {
  const bus = req.app?.locals?.cacheBus as CacheBus | undefined;
  return bus ?? getCacheBus();
}

const limitQuerySchema = z.object({
  limit: z
    .union([z.string(), z.number()])
    .optional()
    .transform((val) => {
      if (val === undefined) return 50;
      if (typeof val === 'string' && val.trim() === '') return 50;
      return Number(val);
    })
    .refine((val) => Number.isInteger(val) && val >= 1 && val <= 200, {
      message: 'limit must be an integer between 1 and 200.',
    }),
});

function toIsoString(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

/**
 * GET /api/notifications/stream
 * Authenticated per-user Server-Sent Events stream subscribed to CacheBus
 * `user:notifications:<userId>`, with 15s heartbeats and clean disconnect cleanup.
 */
notificationsRouter.get('/stream', async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.auth!.user.id;
  const cacheBus = getRequestCacheBus(req);
  const channel = userNotificationsChannel(userId);

  // Enforce per-user stream concurrency cap (evict oldest)
  let userSet = activeNotificationStreams.get(userId);
  if (!userSet) {
    userSet = new Set();
    activeNotificationStreams.set(userId, userSet);
  }
  while (userSet.size >= MAX_CONCURRENT_NOTIFICATION_STREAMS_PER_USER) {
    const oldest = userSet.values().next().value as
      | ActiveNotificationStreamHandle
      | undefined;
    if (!oldest) break;
    oldest.close();
  }

  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  let closed = false;
  let unsubscribe: (() => Promise<void>) | null = null;

  const writeEvent = (eventName: string, payload: unknown) => {
    if (closed || res.writableEnded) return;
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  res.write(': connected\n\n');
  writeEvent('connected', {
    ok: true,
    channel,
    timestamp: new Date().toISOString(),
  });

  const heartbeat = setInterval(() => {
    if (!closed && !res.writableEnded) {
      res.write(': heartbeat\n\n');
    }
  }, SSE_HEARTBEAT_INTERVAL_MS);
  heartbeat.unref?.();

  let handle: ActiveNotificationStreamHandle;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    sseConnections.dec({ stream: 'notifications' });
    clearInterval(heartbeat);

    if (unsubscribe) {
      const fn = unsubscribe;
      unsubscribe = null;
      void fn().catch(() => {});
    }

    const currentSet = activeNotificationStreams.get(userId);
    if (currentSet) {
      currentSet.delete(handle);
      if (currentSet.size === 0) {
        activeNotificationStreams.delete(userId);
      }
    }

    if (!res.writableEnded) {
      res.end();
    }
  };

  handle = { userId, close: cleanup };
  userSet.add(handle);
  sseConnections.inc({ stream: 'notifications' });

  req.on('close', cleanup);
  res.on('close', cleanup);

  try {
    const unsub = await cacheBus.subscribe(channel, (rawMessage) => {
      if (closed || res.writableEnded) return;
      try {
        const parsed = JSON.parse(rawMessage) as Record<string, unknown>;
        writeEvent('notification', parsed);
      } catch {
        writeEvent('notification', {
          type: 'notification',
          userId,
          message: rawMessage,
          createdAt: new Date().toISOString(),
        });
      }
    });

    if (closed) {
      await unsub().catch(() => {});
    } else {
      unsubscribe = unsub;
    }
  } catch (err) {
    writeEvent('error', {
      ok: false,
      error: 'SUBSCRIBE_FAILED',
      message: err instanceof Error ? err.message : 'Failed to subscribe to notification stream.',
    });
    cleanup();
  }
});

/**
 * GET /api/notifications/recent
 * Returns persisted alertEvents and recent orderAuditLogs strictly scoped to req.auth.user.id.
 */
notificationsRouter.get(
  '/recent',
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const userId = req.auth!.user.id;
    const parsed = limitQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: 'VALIDATION_ERROR',
        message: parsed.error.issues[0]?.message ?? 'Invalid limit parameter.',
      });
      return;
    }

    const limit = parsed.data.limit;
    const db = getRequestDb(req);

    try {
      const [rawAlertEvents, rawAuditRows] = await Promise.all([
        db
          .select()
          .from(alertEvents)
          .where(eq(alertEvents.userId, userId))
          .orderBy(desc(alertEvents.createdAt))
          .limit(limit),
        db
          .select({
            id: orderAuditLogs.id,
            orderId: orderAuditLogs.orderId,
            accountId: orderAuditLogs.accountId,
            userId: orderAuditLogs.userId,
            fromStatus: orderAuditLogs.fromStatus,
            toStatus: orderAuditLogs.toStatus,
            actor: orderAuditLogs.actor,
            reason: orderAuditLogs.reason,
            metadata: orderAuditLogs.metadata,
            createdAt: orderAuditLogs.createdAt,
            symbol: orders.symbol,
            side: orders.side,
            orderType: orders.orderType,
            qty: orders.qty,
            avgFillPrice: orders.avgFillPrice,
          })
          .from(orderAuditLogs)
          .leftJoin(orders, eq(orderAuditLogs.orderId, orders.id))
          .where(eq(orderAuditLogs.userId, userId))
          .orderBy(desc(orderAuditLogs.createdAt))
          .limit(limit),
      ]);

      const mappedAlertEvents = rawAlertEvents.map((row) => ({
        id: row.id,
        alertId: row.alertId,
        userId: row.userId,
        symbol: row.symbol,
        message: row.message,
        payload:
          row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload)
            ? row.payload
            : {},
        deliveryStatus: row.deliveryStatus,
        createdAt: toIsoString(row.createdAt),
      }));

      const mappedAuditLogs = rawAuditRows.map((row) => ({
        id: row.id,
        orderId: row.orderId,
        accountId: row.accountId,
        userId: row.userId,
        symbol: row.symbol ?? undefined,
        side: row.side ?? undefined,
        orderType: row.orderType ?? undefined,
        qty: row.qty ?? undefined,
        avgFillPrice: row.avgFillPrice ?? undefined,
        fromStatus: row.fromStatus,
        toStatus: row.toStatus,
        actor: row.actor,
        reason: row.reason,
        metadata:
          row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
            ? row.metadata
            : {},
        createdAt: toIsoString(row.createdAt),
      }));

      const unified: UserNotificationEvent[] = [
        ...mappedAlertEvents.map((ev): UserNotificationEvent => ({
          id: ev.id,
          type: 'alert_triggered',
          userId: ev.userId,
          symbol: ev.symbol,
          title: `${ev.symbol} Alert Triggered`,
          message: ev.message,
          severity: ev.deliveryStatus.includes('blocked_ssrf') || ev.deliveryStatus.includes('failed')
            ? 'warning'
            : 'info',
          deliveryStatus: ev.deliveryStatus,
          createdAt: ev.createdAt,
          data: {
            alertId: ev.alertId,
            ...ev.payload,
          },
        })),
        ...mappedAuditLogs.map((log): UserNotificationEvent => {
          const isKill =
            log.actor === 'kill_switch' ||
            (log.reason?.toLowerCase().includes('kill switch') ?? false);
          const isFilled = log.toStatus === 'filled' || log.toStatus === 'partially_filled';
          const isRejected = log.toStatus === 'rejected';
          const symLabel = log.symbol ? `${log.symbol} ` : '';
          const qtyLabel =
            log.qty !== undefined && log.avgFillPrice !== undefined && log.avgFillPrice !== null
              ? `${log.qty} @ ${log.avgFillPrice}`
              : log.qty !== undefined
                ? `qty ${log.qty}`
                : '';

          return {
            id: log.id,
            type: isKill ? 'kill_switch' : isFilled ? 'order_filled' : 'order_update',
            userId: log.userId,
            symbol: log.symbol,
            title: isKill
              ? 'Emergency Kill Switch'
              : `${symLabel}Order ${log.toStatus.toUpperCase()}`,
            message:
              log.reason ||
              `${symLabel}${log.side?.toUpperCase() ?? ''} ${qtyLabel} transitioned ${log.fromStatus ?? 'new'} → ${log.toStatus} (${log.actor})`.trim(),
            severity: isKill || isRejected ? 'critical' : isFilled ? 'success' : 'info',
            createdAt: log.createdAt,
            data: {
              orderId: log.orderId,
              accountId: log.accountId,
              fromStatus: log.fromStatus,
              toStatus: log.toStatus,
              actor: log.actor,
              symbol: log.symbol,
              side: log.side,
              orderType: log.orderType,
              qty: log.qty,
              avgFillPrice: log.avgFillPrice,
              metadata: log.metadata,
            },
          };
        }),
      ]
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
        .slice(0, limit);

      res.json({
        ok: true,
        alertEvents: mappedAlertEvents,
        orderAuditLogs: mappedAuditLogs,
        items: unified,
        workers: getWorkersHealth(),
      });
    } catch (err) {
      next(err);
    }
  },
);

/**
 * GET /api/notifications/workers
 * Returns live operational health of the 24/7 server-side AlertWorker & ForwardTestWorker.
 */
notificationsRouter.get('/workers', (_req: AuthenticatedRequest, res: Response) => {
  res.json({
    ok: true,
    workers: getWorkersHealth(),
  });
});
