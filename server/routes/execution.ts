import { Router, type NextFunction, type Response } from 'express';
import { z } from 'zod';
import {
  BROKER_IDS,
  ORDER_SIDES,
  ORDER_TYPES,
  TRADING_BOT_STATUSES,
  type OrderSubmitRequest,
} from '../../shared/executionTypes.js';
import type { CacheBus } from '../cache/redisBus.js';
import { ExecutionError } from '../execution/brokerAdapters.js';
import {
  cancelOrder,
  createBot,
  deleteBot,
  engageKillSwitch,
  getAccountSnapshot,
  listAuditLogs,
  listBots,
  listLedgerEntries,
  resetKillSwitch,
  submitOrder,
  switchBrokerMode,
  updateBot,
  updateRiskLimits,
  type ExecutionOptions,
} from '../execution/executionService.js';
import {
  getRequestDb,
  requireAuth,
  type AuthenticatedRequest,
} from '../middleware/auth.js';
import { SsrfBlockedError, type DnsLookupFn } from '../security/ssrf.js';

export const executionRouter = Router();

// Every execution endpoint requires an authenticated user session.
executionRouter.use(requireAuth);

// ============================================================================
// Zod validation schemas
// ============================================================================

const positive = z.number().finite().positive();
const idSchema = z.string().trim().min(1).max(128);

const submitOrderSchema = z
  .object({
    accountId: idSchema.optional(),
    idempotencyKey: z.string().trim().min(1).max(160),
    symbol: z.string().trim().min(1).max(32),
    side: z.enum(ORDER_SIDES as unknown as [string, ...string[]]),
    orderType: z.enum(ORDER_TYPES as unknown as [string, ...string[]]),
    qty: positive.max(1e9),
    limitPrice: positive.optional(),
    stopPrice: positive.optional(),
    stopLoss: positive.optional(),
    takeProfit: positive.optional(),
    referencePrice: positive.optional(),
    confirmedByUser: z.boolean().optional(),
    /** Clients may only self-identify as `user` or `agent`; workers/broker/risk actors are server-internal. */
    actor: z.enum(['user', 'agent']).optional(),
  })
  .strict();

const accountQuerySchema = z.object({
  accountId: idSchema.optional(),
  limit: z
    .union([z.string(), z.number()])
    .optional()
    .transform((v) => (v === undefined || v === '' ? undefined : Number(v)))
    .refine((v) => v === undefined || (Number.isInteger(v) && v >= 1 && v <= 1000), {
      message: 'limit must be an integer between 1 and 1000.',
    }),
  orderId: idSchema.optional(),
});

const riskSchema = z
  .object({
    accountId: idSchema.optional(),
    maxPositionPct: z.number().finite().min(0.1).max(1000).optional(),
    maxDailyDrawdownPct: z.number().finite().min(0.1).max(100).optional(),
    maxLeverage: z.number().finite().min(0.1).max(50).optional(),
  })
  .strict()
  .refine(
    (v) => v.maxPositionPct !== undefined || v.maxDailyDrawdownPct !== undefined || v.maxLeverage !== undefined,
    { message: 'At least one risk limit must be provided.' },
  );

const killSwitchSchema = z
  .object({
    accountId: idSchema.optional(),
    reason: z.string().trim().max(500).optional(),
    flattenPositions: z.boolean().optional(),
    engage: z.boolean().optional(),
    latestPrices: z.record(z.string(), positive).optional(),
  })
  .strict();

const brokerModeSchema = z
  .object({
    accountId: idSchema.optional(),
    mode: z.enum(['paper', 'live']),
    brokerId: z.enum(BROKER_IDS as unknown as [string, ...string[]]),
  })
  .strict();

const botStatusSchema = z.enum(TRADING_BOT_STATUSES as unknown as [string, ...string[]]);

const createBotSchema = z
  .object({
    accountId: idSchema.optional(),
    strategyId: idSchema.nullable().optional(),
    name: z.string().trim().min(1).max(120),
    symbol: z.string().trim().min(1).max(32),
    timeframe: z.string().trim().min(1).max(16).optional(),
    status: botStatusSchema.optional(),
    config: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

const updateBotSchema = z
  .object({
    status: botStatusSchema.optional(),
    name: z.string().trim().min(1).max(120).optional(),
    config: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .refine((v) => v.status !== undefined || v.name !== undefined || v.config !== undefined, {
    message: 'Provide status, name, or config to update.',
  });

const idParamsSchema = z.object({ id: idSchema });

// ============================================================================
// Helpers
// ============================================================================

function respondZodError(res: Response, error: z.ZodError): void {
  const first = error.issues[0];
  const prefix = first?.path?.length ? `${first.path.join('.')}: ` : '';
  res.status(400).json({
    ok: false,
    error: 'VALIDATION_ERROR',
    code: 'VALIDATION_ERROR',
    message: first ? `${prefix}${first.message}` : 'Invalid request payload.',
    details: error.issues,
  });
}

function handleError(err: unknown, res: Response, next: NextFunction): void {
  if (err instanceof ExecutionError) {
    res.status(err.statusCode).json({
      ok: false,
      error: err.code,
      code: err.code,
      message: err.message,
      ...(err.details ? { details: err.details } : {}),
    });
    return;
  }
  if (err instanceof SsrfBlockedError) {
    res.status(err.statusCode).json({ ok: false, error: err.code, code: err.code, message: err.message });
    return;
  }
  next(err);
}

function execOpts(req: AuthenticatedRequest): ExecutionOptions {
  const cacheBus = req.app?.locals?.cacheBus as CacheBus | undefined;
  const dnsLookup = req.app?.locals?.dnsLookup as DnsLookupFn | undefined;
  return {
    db: getRequestDb(req),
    ...(cacheBus ? { cacheBus } : {}),
    ...(dnsLookup ? { dnsLookup } : {}),
  };
}

// ============================================================================
// Routes
// ============================================================================

executionRouter.get('/account', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const parsed = accountQuerySchema.safeParse(req.query);
  if (!parsed.success) return respondZodError(res, parsed.error);
  try {
    const snapshot = await getAccountSnapshot(req.auth!.user.id, parsed.data.accountId, {
      ...execOpts(req),
      limit: parsed.data.limit,
    });
    res.json({ ok: true, ...snapshot });
  } catch (err) {
    handleError(err, res, next);
  }
});

executionRouter.post('/orders', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const parsed = submitOrderSchema.safeParse(req.body);
  if (!parsed.success) return respondZodError(res, parsed.error);
  try {
    const body = parsed.data as OrderSubmitRequest;
    const result = await submitOrder(req.auth!.user.id, body, {
      ...execOpts(req),
      actor: body.actor === 'agent' ? 'agent' : 'user',
    });
    const rejected = result.order.status === 'rejected';
    const status = rejected ? 422 : result.idempotentReplay ? 200 : 201;
    res.status(status).json({
      ok: !rejected,
      ...(rejected
        ? {
            error: (result.order.rejectReason ?? 'REJECTED').split(':')[0],
            code: (result.order.rejectReason ?? 'REJECTED').split(':')[0],
            message: result.order.rejectReason ?? 'Order rejected.',
          }
        : {}),
      ...result,
    });
  } catch (err) {
    handleError(err, res, next);
  }
});

executionRouter.delete('/orders/:id', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const parsed = idParamsSchema.safeParse(req.params);
  if (!parsed.success) return respondZodError(res, parsed.error);
  try {
    const order = await cancelOrder(req.auth!.user.id, parsed.data.id, execOpts(req));
    res.json({ ok: true, order });
  } catch (err) {
    handleError(err, res, next);
  }
});

executionRouter.patch('/risk', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const parsed = riskSchema.safeParse(req.body);
  if (!parsed.success) return respondZodError(res, parsed.error);
  try {
    const { accountId, ...limits } = parsed.data;
    const account = await updateRiskLimits(req.auth!.user.id, accountId, limits, execOpts(req));
    res.json({ ok: true, account });
  } catch (err) {
    handleError(err, res, next);
  }
});

executionRouter.post('/kill-switch', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const parsed = killSwitchSchema.safeParse(req.body ?? {});
  if (!parsed.success) return respondZodError(res, parsed.error);
  try {
    const userId = req.auth!.user.id;
    if (parsed.data.engage === false) {
      const account = await resetKillSwitch(userId, parsed.data.accountId, execOpts(req));
      res.json({ ok: true, account, cancelledOrders: [], killedBots: [], flattenOrders: [] });
      return;
    }
    const result = await engageKillSwitch(
      userId,
      parsed.data.accountId,
      parsed.data.reason || 'Manual Kill Switch engaged by operator',
      {
        ...execOpts(req),
        flattenPositions: parsed.data.flattenPositions === true,
        latestPrices: parsed.data.latestPrices,
      },
    );
    res.json({ ok: true, ...result });
  } catch (err) {
    handleError(err, res, next);
  }
});

executionRouter.patch('/broker-mode', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const parsed = brokerModeSchema.safeParse(req.body);
  if (!parsed.success) return respondZodError(res, parsed.error);
  try {
    const account = await switchBrokerMode(
      req.auth!.user.id,
      parsed.data.accountId,
      {
        mode: parsed.data.mode as 'paper' | 'live',
        brokerId: parsed.data.brokerId as 'paper' | 'alpaca' | 'ibkr' | 'binance',
      },
      execOpts(req),
    );
    res.json({ ok: true, account });
  } catch (err) {
    handleError(err, res, next);
  }
});

executionRouter.get('/ledger', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const parsed = accountQuerySchema.safeParse(req.query);
  if (!parsed.success) return respondZodError(res, parsed.error);
  try {
    const ledger = await listLedgerEntries(req.auth!.user.id, {
      ...execOpts(req),
      accountId: parsed.data.accountId,
      limit: parsed.data.limit,
    });
    res.json({ ok: true, ledger });
  } catch (err) {
    handleError(err, res, next);
  }
});

executionRouter.get('/audit-logs', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const parsed = accountQuerySchema.safeParse(req.query);
  if (!parsed.success) return respondZodError(res, parsed.error);
  try {
    const auditLogs = await listAuditLogs(req.auth!.user.id, {
      ...execOpts(req),
      accountId: parsed.data.accountId,
      orderId: parsed.data.orderId,
      limit: parsed.data.limit,
    });
    res.json({ ok: true, auditLogs });
  } catch (err) {
    handleError(err, res, next);
  }
});

executionRouter.get('/bots', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const parsed = accountQuerySchema.safeParse(req.query);
  if (!parsed.success) return respondZodError(res, parsed.error);
  try {
    const bots = await listBots(req.auth!.user.id, { db: getRequestDb(req), accountId: parsed.data.accountId });
    res.json({ ok: true, bots });
  } catch (err) {
    handleError(err, res, next);
  }
});

executionRouter.post('/bots', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const parsed = createBotSchema.safeParse(req.body);
  if (!parsed.success) return respondZodError(res, parsed.error);
  try {
    const bot = await createBot(
      req.auth!.user.id,
      { ...parsed.data, status: parsed.data.status as never },
      { db: getRequestDb(req) },
    );
    res.status(201).json({ ok: true, bot });
  } catch (err) {
    handleError(err, res, next);
  }
});

executionRouter.patch('/bots/:id', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const params = idParamsSchema.safeParse(req.params);
  if (!params.success) return respondZodError(res, params.error);
  const parsed = updateBotSchema.safeParse(req.body);
  if (!parsed.success) return respondZodError(res, parsed.error);
  try {
    const bot = await updateBot(
      req.auth!.user.id,
      params.data.id,
      { ...parsed.data, status: parsed.data.status as never },
      { db: getRequestDb(req) },
    );
    res.json({ ok: true, bot });
  } catch (err) {
    handleError(err, res, next);
  }
});

executionRouter.delete('/bots/:id', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const params = idParamsSchema.safeParse(req.params);
  if (!params.success) return respondZodError(res, params.error);
  try {
    const deleted = await deleteBot(req.auth!.user.id, params.data.id, { db: getRequestDb(req) });
    if (!deleted) {
      res.status(404).json({ ok: false, error: 'NOT_FOUND', code: 'NOT_FOUND', message: 'Bot not found.' });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    handleError(err, res, next);
  }
});
