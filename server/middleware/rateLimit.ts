import type { NextFunction, Request, Response } from 'express';
import { getCacheBus, type CacheBus } from '../cache/redisBus.js';
import type { AuthenticatedRequest } from './auth.js';

export interface DistributedRateLimitOptions {
  /** Logical bucket namespace, e.g. 'api' or 'auth'. */
  bucket: string;
  /** Maximum requests permitted within windowSeconds. */
  max: number;
  /** Sliding/fixed window TTL in seconds. */
  windowSeconds: number;
  /** Optional explicit CacheBus instance (defaults to req.app.locals.cacheBus or getCacheBus()). */
  cacheBus?: CacheBus;
  /** Key derivation strategy: 'user-or-ip' (default) or 'ip'. */
  keyBy?: 'user-or-ip' | 'ip';
  /** Disable enforcement (e.g. for certain test suites). */
  enabled?: boolean;
  /** Optional predicate to skip rate limiting for a request. */
  skip?: (req: Request) => boolean;
}

function resolveClientIp(req: Request): string {
  if (req.ip && req.ip.trim()) {
    return req.ip.trim().replace(/^::ffff:/, '');
  }
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim().replace(/^::ffff:/, '');
  }
  return req.socket?.remoteAddress?.replace(/^::ffff:/, '') || 'unknown';
}

function resolveCacheBus(req: Request, explicit?: CacheBus): CacheBus {
  if (explicit) return explicit;
  const appBus = req.app?.locals?.cacheBus as CacheBus | undefined;
  return appBus ?? getCacheBus();
}

export function createDistributedRateLimiter(options: DistributedRateLimitOptions) {
  const {
    bucket,
    max,
    windowSeconds,
    cacheBus,
    keyBy = 'user-or-ip',
    enabled = true,
    skip,
  } = options;

  return async (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    if (!enabled || max <= 0 || skip?.(req)) {
      next();
      return;
    }

    const identity =
      keyBy === 'user-or-ip' && req.auth?.user?.id
        ? `u:${req.auth.user.id}`
        : `ip:${resolveClientIp(req)}`;

    const key = `ratelimit:${bucket}:${identity}`;

    try {
      const bus = resolveCacheBus(req, cacheBus);
      const { count, ttlRemainingSeconds } = await bus.incrWithTtl(key, windowSeconds);
      const remaining = Math.max(0, max - count);
      const resetEpochSeconds = Math.ceil(Date.now() / 1000) + ttlRemainingSeconds;

      res.setHeader('X-RateLimit-Limit', String(max));
      res.setHeader('X-RateLimit-Remaining', String(remaining));
      res.setHeader('X-RateLimit-Reset', String(resetEpochSeconds));

      if (count > max) {
        const retryAfter = Math.max(1, ttlRemainingSeconds);
        res.setHeader('Retry-After', String(retryAfter));
        res.status(429).json({
          ok: false,
          error: 'RATE_LIMITED',
          message: 'Too many requests. Please slow down and try again shortly.',
          retryAfterSeconds: retryAfter,
        });
        return;
      }

      next();
    } catch {
      // Fail open on transient cache transport errors rather than taking down the API
      next();
    }
  };
}

export function createAuthRateLimiter(overrides?: Partial<DistributedRateLimitOptions>) {
  const isProd = process.env.NODE_ENV === 'production';
  const defaultMax = isProd ? 20 : 200;
  const envMax = Number(process.env.AUTH_RATE_LIMIT_MAX || '');
  const max =
    overrides?.max ?? (Number.isFinite(envMax) && envMax > 0 ? envMax : defaultMax);

  return createDistributedRateLimiter({
    bucket: 'auth',
    max,
    windowSeconds: overrides?.windowSeconds ?? 900, // 15 min
    keyBy: 'ip',
    cacheBus: overrides?.cacheBus,
    enabled: overrides?.enabled ?? true,
    skip: overrides?.skip,
  });
}

export function createApiRateLimiter(overrides?: Partial<DistributedRateLimitOptions>) {
  const isProd = process.env.NODE_ENV === 'production';
  const defaultMax = isProd ? 300 : 3000;
  const envMax = Number(process.env.API_RATE_LIMIT_MAX || '');
  const max =
    overrides?.max ?? (Number.isFinite(envMax) && envMax > 0 ? envMax : defaultMax);

  return createDistributedRateLimiter({
    bucket: 'api',
    max,
    windowSeconds: overrides?.windowSeconds ?? 60,
    keyBy: 'user-or-ip',
    cacheBus: overrides?.cacheBus,
    enabled: overrides?.enabled ?? true,
    skip: overrides?.skip,
  });
}
