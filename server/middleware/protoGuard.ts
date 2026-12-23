import type { NextFunction, Request, Response } from 'express';

const MAX_DEPTH = 32;

/**
 * Returns the offending path when a parsed JSON value carries a prototype-pollution key:
 * an own `__proto__`, or a `constructor.prototype` chain. Over-deep nesting is also refused.
 */
export function findPollutionKey(value: unknown, depth = 0, path = ''): string | null {
  if (!value || typeof value !== 'object') return null;
  if (depth > MAX_DEPTH) return path || '(too deep)';

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findPollutionKey(value[i], depth + 1, `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }

  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const here = path ? `${path}.${key}` : key;
    if (key === '__proto__') return here;
    if (key === 'constructor') {
      const inner = record[key];
      if (inner && typeof inner === 'object' && Object.prototype.hasOwnProperty.call(inner, 'prototype')) {
        return `${here}.prototype`;
      }
    }
    const hit = findPollutionKey(record[key], depth + 1, here);
    if (hit) return hit;
  }
  return null;
}

/** Rejects JSON bodies and query strings that try to smuggle prototype-pollution keys. */
export function protoPollutionGuard(req: Request, res: Response, next: NextFunction): void {
  if (findPollutionKey(req.body) ?? findPollutionKey(req.query)) {
    res.status(400).json({
      ok: false,
      error: 'VALIDATION_ERROR',
      message: 'Request contains a forbidden key.',
    });
    return;
  }
  next();
}
