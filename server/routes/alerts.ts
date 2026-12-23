import { Router, type NextFunction, type Response } from 'express';
import { z } from 'zod';
import {
  getRequestDb,
  requireAuth,
  type AuthenticatedRequest,
} from '../middleware/auth.js';
import { SsrfBlockedError, type AssertPublicHttpsOptions } from '../security/ssrf.js';
import {
  createAlert,
  deleteAlert,
  listAlertEvents,
  listAlerts,
  updateAlert,
  WorkspaceNotFoundError,
  WorkspaceValidationError,
} from '../services/workspaceService.js';

export const alertsRouter = Router();

// Every alert endpoint requires an authenticated user session.
alertsRouter.use(requireAuth);

// ============================================================================
// Zod Validation Schemas
// ============================================================================

const alertKindSchema = z.enum([
  'price_above',
  'price_below',
  'volatility_cluster',
  'strategy_signal',
]);

const alertChannelSchema = z.union([
  z.string().trim().min(1, 'Alert channel cannot be empty.').max(2048),
  z.record(z.string(), z.unknown()),
]);

const idParamSchema = z.object({
  id: z.string().trim().min(1, 'Alert id is required.').max(128),
});

const limitQuerySchema = z.object({
  limit: z
    .union([z.string(), z.number()])
    .optional()
    .transform((val) => {
      if (val === undefined) return undefined;
      if (typeof val === 'string' && val.trim() === '') return undefined;
      return Number(val);
    })
    .refine((val) => val === undefined || (Number.isInteger(val) && val >= 1 && val <= 200), {
      message: 'limit must be an integer between 1 and 200.',
    }),
});

const createAlertBodySchema = z.object({
  symbol: z.string().trim().min(1, 'Symbol is required.').max(32),
  kind: alertKindSchema,
  condition: z.record(z.string(), z.unknown()).optional(),
  channels: z.array(alertChannelSchema).min(1).max(10).optional(),
  cooldownSeconds: z.number().int().min(0).max(86_400 * 30).optional(),
  active: z.boolean().optional(),
  targetPrice: z.number().finite().positive().optional(),
  threshold: z.number().finite().optional(),
  note: z.string().trim().max(500).optional(),
  webhookUrl: z.string().trim().max(2048).optional(),
});

const updateAlertBodySchema = z.object({
  symbol: z.string().trim().min(1).max(32).optional(),
  kind: alertKindSchema.optional(),
  condition: z.record(z.string(), z.unknown()).optional(),
  channels: z.array(alertChannelSchema).min(1).max(10).optional(),
  cooldownSeconds: z.number().int().min(0).max(86_400 * 30).optional(),
  active: z.boolean().optional(),
  targetPrice: z.number().finite().positive().optional(),
  threshold: z.number().finite().optional(),
  note: z.string().trim().max(500).nullable().optional(),
  webhookUrl: z.string().trim().max(2048).nullable().optional(),
});

// ============================================================================
// Response & Error Helpers
// ============================================================================

function getUserIdOr401(req: AuthenticatedRequest, res: Response): string | null {
  const userId = req.auth?.user.id;
  if (!userId) {
    res.status(401).json({
      ok: false,
      error: 'UNAUTHORIZED',
      message: 'Authentication required.',
    });
    return null;
  }
  return userId;
}

function getRequestSsrfOptions(req: AuthenticatedRequest): AssertPublicHttpsOptions | undefined {
  return req.app?.locals?.ssrfOptions as AssertPublicHttpsOptions | undefined;
}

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

function handleAlertError(err: unknown, res: Response, next: NextFunction): void {
  if (err instanceof SsrfBlockedError) {
    res.status(err.statusCode).json({
      ok: false,
      error: err.code,
      code: err.code,
      message: err.message,
    });
    return;
  }
  if (err instanceof WorkspaceValidationError) {
    res.status(err.statusCode).json({
      ok: false,
      error: err.code,
      code: err.code,
      message: err.message,
    });
    return;
  }
  if (err instanceof WorkspaceNotFoundError) {
    res.status(err.statusCode).json({
      ok: false,
      error: err.code,
      code: err.code,
      message: err.message,
    });
    return;
  }
  next(err);
}

// ============================================================================
// Routes
// ============================================================================

alertsRouter.get('/', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const userId = getUserIdOr401(req, res);
  if (!userId) return;

  const parsedQuery = limitQuerySchema.safeParse(req.query);
  if (!parsedQuery.success) {
    respondZodError(res, parsedQuery.error);
    return;
  }

  try {
    const db = getRequestDb(req);
    const [alerts, events] = await Promise.all([
      listAlerts(userId, db),
      listAlertEvents(userId, parsedQuery.data.limit, db),
    ]);
    res.json({ ok: true, alerts, events });
  } catch (err) {
    handleAlertError(err, res, next);
  }
});

alertsRouter.get('/events', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const userId = getUserIdOr401(req, res);
  if (!userId) return;

  const parsedQuery = limitQuerySchema.safeParse(req.query);
  if (!parsedQuery.success) {
    respondZodError(res, parsedQuery.error);
    return;
  }

  try {
    const db = getRequestDb(req);
    const events = await listAlertEvents(userId, parsedQuery.data.limit, db);
    res.json({ ok: true, events });
  } catch (err) {
    handleAlertError(err, res, next);
  }
});

alertsRouter.post('/', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const userId = getUserIdOr401(req, res);
  if (!userId) return;

  const parsed = createAlertBodySchema.safeParse(req.body);
  if (!parsed.success) {
    respondZodError(res, parsed.error);
    return;
  }

  try {
    const db = getRequestDb(req);
    const ssrf = getRequestSsrfOptions(req);
    const alert = await createAlert(userId, parsed.data, db, ssrf ? { ssrf } : undefined);
    res.status(201).json({ ok: true, alert });
  } catch (err) {
    handleAlertError(err, res, next);
  }
});

alertsRouter.patch('/:id', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const userId = getUserIdOr401(req, res);
  if (!userId) return;

  const parsedParams = idParamSchema.safeParse(req.params);
  if (!parsedParams.success) {
    respondZodError(res, parsedParams.error);
    return;
  }

  const parsedBody = updateAlertBodySchema.safeParse(req.body);
  if (!parsedBody.success) {
    respondZodError(res, parsedBody.error);
    return;
  }

  try {
    const db = getRequestDb(req);
    const ssrf = getRequestSsrfOptions(req);
    const alert = await updateAlert(
      userId,
      parsedParams.data.id,
      parsedBody.data,
      db,
      ssrf ? { ssrf } : undefined,
    );
    if (!alert) {
      res.status(404).json({
        ok: false,
        error: 'NOT_FOUND',
        code: 'NOT_FOUND',
        message: 'Alert not found.',
      });
      return;
    }
    res.json({ ok: true, alert });
  } catch (err) {
    handleAlertError(err, res, next);
  }
});

alertsRouter.delete('/:id', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const userId = getUserIdOr401(req, res);
  if (!userId) return;

  const parsedParams = idParamSchema.safeParse(req.params);
  if (!parsedParams.success) {
    respondZodError(res, parsedParams.error);
    return;
  }

  try {
    const db = getRequestDb(req);
    const deleted = await deleteAlert(userId, parsedParams.data.id, db);
    if (!deleted) {
      res.status(404).json({
        ok: false,
        error: 'NOT_FOUND',
        code: 'NOT_FOUND',
        message: 'Alert not found.',
      });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    handleAlertError(err, res, next);
  }
});
