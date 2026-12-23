import cookieParser from 'cookie-parser';
import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import { getCacheBus, type CacheBus } from './cache/redisBus.js';
import {
  checkDbHealth,
  getDbHandle,
  type AppDb,
  type DbHandle,
} from './db/client.js';
import { optionalAuth } from './middleware/auth.js';
import { protoPollutionGuard } from './middleware/protoGuard.js';
import {
  createHttpLoggerMiddleware,
  logger,
  requestIdMiddleware,
} from './middleware/logger.js';
import {
  createApiRateLimiter,
  type DistributedRateLimitOptions,
} from './middleware/rateLimit.js';
import { createCsrfMiddleware } from './middleware/csrf.js';
import {
  createCorsMiddleware,
  createHelmetMiddleware,
} from './middleware/security.js';
import { evaluateReadiness } from './observability/readiness.js';
import type { MarketFeedHub } from './market/feedHub.js';
import { metricsHandler, metricsMiddleware, tracingMiddleware } from './observability/http.js';
import { adminRouter } from './routes/admin.js';
import { aiRouter } from './routes/ai.js';
import { alertsRouter } from './routes/alerts.js';
import { createAuthRouter } from './routes/auth.js';
import { bigqueryRouter } from './routes/bigquery.js';
import { connectionsRouter } from './routes/connections.js';
import { executionRouter } from './routes/execution.js';
import {
  closeUserMarketStreams,
  marketRouter,
} from './routes/market.js';
import {
  closeUserNotificationStreams,
  notificationsRouter,
} from './routes/notifications.js';
import { strategyRouter } from './routes/strategy.js';
import { workspaceRouter } from './routes/workspace.js';
import { redactSecretsForLogs } from './security/cryptoEnvelope.js';
import type { DnsLookupFn } from './security/ssrf.js';
import {
  DEFAULT_GEMINI_MODEL,
  isGeminiConfigured,
} from './services/geminiClient.js';

export interface CreateAppOptions {
  dbHandle?: DbHandle;
  db?: AppDb;
  cacheBus?: CacheBus;
  isProduction?: boolean;
  corsOrigins?: string[];
  dnsLookup?: DnsLookupFn;
  enableLogging?: boolean;
  apiRateLimit?: Partial<DistributedRateLimitOptions>;
  authRateLimit?: Partial<DistributedRateLimitOptions>;
}

export function createApp(options?: CreateAppOptions): Express {
  const app = express();
  const isProduction = options?.isProduction ?? process.env.NODE_ENV === 'production';

  app.set('trust proxy', true);
  app.disable('x-powered-by');

  const resolvedDb = options?.db ?? options?.dbHandle?.db;
  if (options?.dbHandle) {
    app.locals.dbHandle = options.dbHandle;
  }
  if (resolvedDb) {
    app.locals.db = resolvedDb;
  }
  if (options?.cacheBus) {
    app.locals.cacheBus = options.cacheBus;
  }
  if (options?.dnsLookup) {
    app.locals.dnsLookup = options.dnsLookup;
  }

  // Request correlation ID & structured redacted logging
  app.use(requestIdMiddleware);
  app.use(metricsMiddleware);
  app.use(tracingMiddleware);
  if (options?.enableLogging !== false) {
    app.use(createHttpLoggerMiddleware());
  }

  // Security headers, strict CORS allowlist, cookie parsing, body parsing
  app.use(createHelmetMiddleware({ isProduction }));
  app.use(
    createCorsMiddleware({
      isProduction,
      corsOrigins: options?.corsOrigins,
    }),
  );
  app.use(cookieParser());
  app.use(express.json({ limit: '16mb' }));
  app.use(express.urlencoded({ extended: true, limit: '4mb' }));
  app.use(protoPollutionGuard);

  // CSRF defense-in-depth for cookie-authenticated state-changing API requests
  // (strict Origin/Referer validation + double-submit token; Bearer API clients
  // and safe methods are exempt).
  app.use('/api', createCsrfMiddleware({ isProduction, corsOrigins: options?.corsOrigins }));

  // Public liveness probe
  app.get('/healthz', (_req, res) => {
    res.status(200).json({
      ok: true,
      status: 'alive',
      service: 'tv-ultra-agent-terminal',
      timestamp: new Date().toISOString(),
    });
  });

  // Public readiness probe (verifies DB + CacheBus connectivity)
  app.get('/readyz', async (req, res) => {
    const handle = (req.app.locals.dbHandle as DbHandle | undefined) ?? getDbHandle();
    const bus = (req.app.locals.cacheBus as CacheBus | undefined) ?? getCacheBus();

    const [dbHealth, cacheHealth] = await Promise.all([
      checkDbHealth(handle),
      bus.healthCheck(),
    ]);

    const report = evaluateReadiness({
      db: dbHealth,
      cache: cacheHealth,
      marketFeedHub: req.app.locals.marketFeedHub as MarketFeedHub | undefined,
    });
    const ready = report.ready;
    if (!ready) res.setHeader('Retry-After', '5');
    res.status(ready ? 200 : 503).json({
      ok: ready,
      status: ready ? 'ready' : 'degraded',
      db: dbHealth,
      cache: cacheHealth,
      components: report.components,
      timestamp: new Date().toISOString(),
    });
  });

  // Protected Prometheus metrics (METRICS_TOKEN bearer or admin session)
  app.get('/metrics', metricsHandler);

  // Backward-compatible public API health endpoint
  app.get('/api/health', (_req, res) => {
    res.status(200).json({
      ok: true,
      service: 'tv-ultra-agent-terminal',
      agentModel: DEFAULT_GEMINI_MODEL,
      agentConfigured: isGeminiConfigured(),
      timestamp: new Date().toISOString(),
    });
  });

  // Attach req.auth early when valid credentials exist so distributed rate limiting
  // keys authenticated traffic by userId and anonymous traffic by IP.
  app.use('/api', optionalAuth);
  app.use(
    '/api',
    createApiRateLimiter({
      cacheBus: options?.cacheBus,
      ...options?.apiRateLimit,
    }),
  );

  // Auth & RBAC Admin routers
  app.use(
    '/api/auth',
    createAuthRouter({
      authRateLimit: {
        cacheBus: options?.cacheBus,
        ...options?.authRateLimit,
      },
      onUserLogout: (userId) => {
        closeUserMarketStreams(userId);
        closeUserNotificationStreams(userId);
      },
    }),
  );
  app.use('/api/admin', adminRouter);

  // Multi-tenant Workspace, Alerts, Execution & Real-Time Notifications routers
  app.use('/api/workspace', workspaceRouter);
  app.use('/api/alerts', alertsRouter);
  app.use('/api/execution', executionRouter);
  app.use('/api/notifications', notificationsRouter);

  // Protected domain routers
  app.use('/api/market', marketRouter);
  app.use('/api', connectionsRouter);
  app.use('/api', aiRouter);
  app.use('/api', bigqueryRouter);
  app.use('/api', strategyRouter);

  // API 404 fallback
  app.use('/api', (_req, res) => {
    res.status(404).json({
      ok: false,
      error: 'NOT_FOUND',
      message: 'API endpoint not found.',
    });
  });

  // API JSON error handler (never leaks raw secrets)
  app.use('/api', (err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const parseErr = err as { type?: string; status?: number; statusCode?: number };
    if (parseErr?.type === 'entity.parse.failed' || parseErr?.status === 400) {
      if (!res.headersSent) {
        res.status(400).json({
          ok: false,
          error: 'INVALID_JSON',
          message: 'Malformed JSON request body.',
        });
      }
      return;
    }

    const rawMessage = err instanceof Error ? err.message : 'Internal server error';
    const safeMessage = redactSecretsForLogs(rawMessage);
    const reqId = (req as Request & { id?: string }).id;
    logger.error({ err: redactSecretsForLogs(err), requestId: reqId }, 'Unhandled API error');

    if (!res.headersSent) {
      res.status(500).json({
        ok: false,
        error: 'INTERNAL_ERROR',
        message: isProduction ? 'Internal server error.' : safeMessage,
      });
    }
  });

  return app;
}
