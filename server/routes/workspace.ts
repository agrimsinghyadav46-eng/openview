import { Router, type NextFunction, type Response } from 'express';
import { z } from 'zod';
import {
  getRequestDb,
  requireAuth,
  type AuthenticatedRequest,
} from '../middleware/auth.js';
import {
  createStrategyScript,
  deleteChartLayout,
  deleteStrategyScript,
  ensureUserWorkspaceDefaults,
  listAlertEvents,
  listAlerts,
  listBacktestRuns,
  listChartLayouts,
  listStrategyScripts,
  saveActiveChartLayout,
  upsertDefaultWatchlist,
  WorkspaceNotFoundError,
  WorkspaceValidationError,
} from '../services/workspaceService.js';

export const workspaceRouter = Router();

// Every workspace endpoint requires an authenticated user session.
workspaceRouter.use(requireAuth);

// ============================================================================
// Zod Validation Schemas
// ============================================================================

const idParamSchema = z.object({
  id: z.string().trim().min(1, 'Resource id is required.').max(128),
});

const upsertWatchlistBodySchema = z.object({
  name: z.string().trim().min(1, 'Watchlist name cannot be empty.').max(120).optional(),
  symbols: z
    .array(z.string().trim().min(1, 'Symbol cannot be empty.').max(32))
    .max(100, 'Watchlist cannot exceed 100 symbols.'),
});

const saveActiveLayoutBodySchema = z.object({
  id: z.string().trim().min(1).max(128).optional(),
  name: z.string().trim().min(1, 'Layout name cannot be empty.').max(120).optional(),
  symbol: z.string().trim().min(1, 'Symbol cannot be empty.').max(32).optional(),
  timeframe: z.string().trim().min(1, 'Timeframe cannot be empty.').max(16).optional(),
  chartStyle: z.string().trim().min(1, 'Chart style cannot be empty.').max(32).optional(),
  indicators: z.array(z.unknown()).max(100).optional(),
  drawings: z.array(z.unknown()).max(2_000).optional(),
  appearance: z.record(z.string(), z.unknown()).optional(),
  isDefault: z.boolean().optional(),
  createNew: z.boolean().optional(),
});

const createStrategyBodySchema = z.object({
  name: z.string().trim().min(1, 'Strategy name is required.').max(160),
  language: z.string().trim().min(1).max(40).optional(),
  sourceCode: z.string().min(1, 'Strategy sourceCode is required.').max(200_000),
  config: z.record(z.string(), z.unknown()).optional(),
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

function handleWorkspaceError(err: unknown, res: Response, next: NextFunction): void {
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

workspaceRouter.get('/bootstrap', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const userId = getUserIdOr401(req, res);
  if (!userId) return;

  try {
    const db = getRequestDb(req);
    const { watchlist, activeLayout } = await ensureUserWorkspaceDefaults(userId, db);
    const [layouts, alerts, recentAlertEvents] = await Promise.all([
      listChartLayouts(userId, db),
      listAlerts(userId, db),
      listAlertEvents(userId, 50, db),
    ]);

    res.json({
      ok: true,
      watchlist,
      layouts,
      activeLayout,
      alerts,
      recentAlertEvents,
    });
  } catch (err) {
    handleWorkspaceError(err, res, next);
  }
});

workspaceRouter.put('/watchlist', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const userId = getUserIdOr401(req, res);
  if (!userId) return;

  const parsed = upsertWatchlistBodySchema.safeParse(req.body);
  if (!parsed.success) {
    respondZodError(res, parsed.error);
    return;
  }

  try {
    const db = getRequestDb(req);
    const watchlist = await upsertDefaultWatchlist(userId, parsed.data, db);
    res.json({ ok: true, watchlist });
  } catch (err) {
    handleWorkspaceError(err, res, next);
  }
});

workspaceRouter.get('/layouts', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const userId = getUserIdOr401(req, res);
  if (!userId) return;

  try {
    const db = getRequestDb(req);
    const layouts = await listChartLayouts(userId, db);
    res.json({ ok: true, layouts });
  } catch (err) {
    handleWorkspaceError(err, res, next);
  }
});

workspaceRouter.put('/layouts/active', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const userId = getUserIdOr401(req, res);
  if (!userId) return;

  const parsed = saveActiveLayoutBodySchema.safeParse(req.body);
  if (!parsed.success) {
    respondZodError(res, parsed.error);
    return;
  }

  try {
    const db = getRequestDb(req);
    const layout = await saveActiveChartLayout(userId, parsed.data, db);
    res.json({ ok: true, layout });
  } catch (err) {
    handleWorkspaceError(err, res, next);
  }
});

workspaceRouter.delete('/layouts/:id', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const userId = getUserIdOr401(req, res);
  if (!userId) return;

  const parsedParams = idParamSchema.safeParse(req.params);
  if (!parsedParams.success) {
    respondZodError(res, parsedParams.error);
    return;
  }

  try {
    const db = getRequestDb(req);
    const deleted = await deleteChartLayout(userId, parsedParams.data.id, db);
    if (!deleted) {
      res.status(404).json({
        ok: false,
        error: 'NOT_FOUND',
        code: 'NOT_FOUND',
        message: 'Chart layout not found.',
      });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    handleWorkspaceError(err, res, next);
  }
});

workspaceRouter.get('/strategies', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const userId = getUserIdOr401(req, res);
  if (!userId) return;

  try {
    const db = getRequestDb(req);
    const strategies = await listStrategyScripts(userId, db);
    res.json({ ok: true, strategies });
  } catch (err) {
    handleWorkspaceError(err, res, next);
  }
});

workspaceRouter.post('/strategies', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const userId = getUserIdOr401(req, res);
  if (!userId) return;

  const parsed = createStrategyBodySchema.safeParse(req.body);
  if (!parsed.success) {
    respondZodError(res, parsed.error);
    return;
  }

  try {
    const db = getRequestDb(req);
    const strategy = await createStrategyScript(userId, parsed.data, db);
    res.status(201).json({ ok: true, strategy });
  } catch (err) {
    handleWorkspaceError(err, res, next);
  }
});

workspaceRouter.delete('/strategies/:id', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const userId = getUserIdOr401(req, res);
  if (!userId) return;

  const parsedParams = idParamSchema.safeParse(req.params);
  if (!parsedParams.success) {
    respondZodError(res, parsedParams.error);
    return;
  }

  try {
    const db = getRequestDb(req);
    const deleted = await deleteStrategyScript(userId, parsedParams.data.id, db);
    if (!deleted) {
      res.status(404).json({
        ok: false,
        error: 'NOT_FOUND',
        code: 'NOT_FOUND',
        message: 'Strategy script not found.',
      });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    handleWorkspaceError(err, res, next);
  }
});

workspaceRouter.get('/backtests', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const userId = getUserIdOr401(req, res);
  if (!userId) return;

  const parsedQuery = limitQuerySchema.safeParse(req.query);
  if (!parsedQuery.success) {
    respondZodError(res, parsedQuery.error);
    return;
  }

  try {
    const db = getRequestDb(req);
    const backtests = await listBacktestRuns(userId, parsedQuery.data.limit, db);
    res.json({ ok: true, backtests });
  } catch (err) {
    handleWorkspaceError(err, res, next);
  }
});
