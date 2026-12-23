import type { NextFunction, Request, Response } from 'express';
import { getDb, type AppDb } from '../db/client.js';
import { authenticateSessionToken } from '../services/authService.js';

export const SESSION_COOKIE_NAME = 'tv_ultra_session';

export interface AuthUserContext {
  id: string;
  email: string;
  displayName: string;
  role: 'user' | 'admin';
  dailyTokenQuota: number;
}

export interface AuthContext {
  user: AuthUserContext;
  sessionId: string;
}

export interface AuthenticatedRequest extends Request {
  auth?: AuthContext;
}

export function isSecureCookieEnabled(): boolean {
  if (process.env.SESSION_COOKIE_SECURE?.trim().toLowerCase() === 'true') {
    return true;
  }
  if (process.env.SESSION_COOKIE_SECURE?.trim().toLowerCase() === 'false') {
    return false;
  }
  return process.env.NODE_ENV === 'production';
}

export function setSessionCookie(res: Response, token: string, expiresAt: Date): void {
  res.cookie(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isSecureCookieEnabled(),
    path: '/',
    expires: expiresAt,
  });
}

export function clearSessionCookie(res: Response): void {
  res.clearCookie(SESSION_COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isSecureCookieEnabled(),
    path: '/',
  });
}

function parseCookieHeaderValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  const segments = cookieHeader.split(';');
  for (const segment of segments) {
    const eqIdx = segment.indexOf('=');
    if (eqIdx === -1) continue;
    const key = segment.slice(0, eqIdx).trim();
    if (key !== name) continue;
    const rawVal = segment.slice(eqIdx + 1).trim();
    if (!rawVal) return null;
    try {
      return decodeURIComponent(rawVal);
    } catch {
      return rawVal;
    }
  }
  return null;
}

export function extractSessionToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match && match[1]?.trim()) {
      return match[1].trim();
    }
  }

  const parsedCookies = (req as Request & { cookies?: Record<string, unknown> }).cookies;
  if (parsedCookies && typeof parsedCookies[SESSION_COOKIE_NAME] === 'string') {
    const cookieVal = (parsedCookies[SESSION_COOKIE_NAME] as string).trim();
    if (cookieVal) return cookieVal;
  }

  return parseCookieHeaderValue(req.headers.cookie, SESSION_COOKIE_NAME);
}

export function getRequestDb(req: Request): AppDb {
  const appDb = req.app?.locals?.db as AppDb | undefined;
  return appDb ?? getDb();
}

export async function optionalAuth(
  req: AuthenticatedRequest,
  _res: Response,
  next: NextFunction,
): Promise<void> {
  if (req.auth) {
    next();
    return;
  }

  const token = extractSessionToken(req);
  if (!token) {
    next();
    return;
  }

  try {
    const ctx = await authenticateSessionToken(token, getRequestDb(req));
    if (ctx) {
      req.auth = ctx;
    }
  } catch {
    // optionalAuth never blocks or errors out on auth lookup failure
  }
  next();
}

export async function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  if (req.auth) {
    next();
    return;
  }

  const token = extractSessionToken(req);
  if (!token) {
    res.status(401).json({
      ok: false,
      error: 'UNAUTHORIZED',
      message: 'Authentication required.',
    });
    return;
  }

  try {
    const ctx = await authenticateSessionToken(token, getRequestDb(req));
    if (!ctx) {
      res.status(401).json({
        ok: false,
        error: 'UNAUTHORIZED',
        message: 'Authentication required.',
      });
      return;
    }
    req.auth = ctx;
    next();
  } catch (err) {
    next(err);
  }
}

export function requireRole(...roles: Array<'user' | 'admin'>) {
  const allowed = new Set<'user' | 'admin'>(roles);
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    if (!req.auth) {
      res.status(401).json({
        ok: false,
        error: 'UNAUTHORIZED',
        message: 'Authentication required.',
      });
      return;
    }

    if (!allowed.has(req.auth.user.role)) {
      res.status(403).json({
        ok: false,
        error: 'FORBIDDEN',
        message: 'Insufficient permissions.',
      });
      return;
    }

    next();
  };
}
