import { timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { optionalAuth, type AuthenticatedRequest } from '../middleware/auth.js';
import { httpRequestDuration, renderMetrics, startTimer } from './metrics.js';
import { startSpan } from './tracing.js';

/** Records latency per route template + status. Uses the matched route pattern, never the raw URL. */
export function metricsMiddleware(req: Request, res: Response, next: NextFunction): void {
  const elapsed = startTimer();
  res.once('finish', () => {
    const pattern = req.route?.path;
    const route =
      typeof pattern === 'string' ? `${req.baseUrl ?? ''}${pattern}` || '/' : 'unmatched';
    httpRequestDuration.observe(elapsed(), {
      method: req.method,
      route,
      status: String(res.statusCode),
    });
  });
  next();
}

/** Optional OTel server span per request (no-op unless tracing is configured). */
export function tracingMiddleware(req: Request, res: Response, next: NextFunction): void {
  const span = startSpan('http.request', { 'http.method': req.method });
  res.once('close', () => {
    const pattern = req.route?.path;
    span.setAttribute('http.route', typeof pattern === 'string' ? `${req.baseUrl ?? ''}${pattern}` : 'unmatched');
    span.setAttribute('http.status_code', res.statusCode);
    span.end();
  });
  next();
}

function tokensEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/**
 * GET /metrics handler. Authorised by `Authorization: Bearer <METRICS_TOKEN>` (when METRICS_TOKEN is set)
 * or by an authenticated admin session. Anything else is rejected; the endpoint is never public.
 */
export async function metricsHandler(req: Request, res: Response): Promise<void> {
  res.setHeader('Cache-Control', 'no-store');
  const configured = process.env.METRICS_TOKEN?.trim();
  const header = req.headers.authorization;
  const bearer = typeof header === 'string' ? /^Bearer\s+(.+)$/i.exec(header.trim())?.[1]?.trim() : undefined;

  let allowed = Boolean(configured && bearer && tokensEqual(bearer, configured));
  if (!allowed) {
    try {
      await new Promise<void>((resolve) => {
        void optionalAuth(req, res, () => resolve());
      });
    } catch {
      // fall through to rejection
    }
    allowed = (req as AuthenticatedRequest).auth?.user.role === 'admin';
  }

  if (!allowed) {
    const hasCreds = Boolean(bearer) || Boolean(req.headers.cookie);
    res.status(hasCreds ? 403 : 401).json({
      ok: false,
      error: hasCreds ? 'FORBIDDEN' : 'UNAUTHORIZED',
      message: 'Metrics require a metrics token or an admin session.',
    });
    return;
  }

  res.status(200).type('text/plain; version=0.0.4; charset=utf-8').send(renderMetrics());
}
