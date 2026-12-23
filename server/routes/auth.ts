import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import {
  clearSessionCookie,
  extractSessionToken,
  getRequestDb,
  optionalAuth,
  requireAuth,
  setSessionCookie,
  type AuthenticatedRequest,
} from '../middleware/auth.js';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '../security/passwordPolicy.js';
import { createAuthRateLimiter, type DistributedRateLimitOptions } from '../middleware/rateLimit.js';
import {
  AuthServiceError,
  changePassword,
  confirmEmailVerification,
  listUserSessions,
  loginUser,
  registerUser,
  requestEmailVerification,
  requestPasswordReset,
  resetPassword,
  revokeSessionByToken,
  revokeUserSessionById,
} from '../services/authService.js';

const registerBodySchema = z.object({
  email: z.string().trim().email('Please provide a valid email address.').max(254),
  // Full strength rules live in validatePasswordStrength (service layer).
  password: z
    .string()
    .min(PASSWORD_MIN_LENGTH, `Password must be at least ${PASSWORD_MIN_LENGTH} characters long.`)
    .max(PASSWORD_MAX_LENGTH, `Password must be at most ${PASSWORD_MAX_LENGTH} characters long.`),
  displayName: z
    .string()
    .trim()
    .min(1, 'Display name is required.')
    .max(80, 'Display name must be at most 80 characters.'),
});

const loginBodySchema = z.object({
  email: z.string().trim().email('Please provide a valid email address.').max(254),
  password: z.string().min(1, 'Password is required.').max(128),
});

const newPasswordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, `Password must be at least ${PASSWORD_MIN_LENGTH} characters long.`)
  .max(PASSWORD_MAX_LENGTH, `Password must be at most ${PASSWORD_MAX_LENGTH} characters long.`);

const changePasswordBodySchema = z.object({
  currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH),
  newPassword: newPasswordSchema,
});
const tokenBodySchema = z.object({ token: z.string().trim().min(16).max(256) });
const forgotBodySchema = z.object({ email: z.string().trim().email().max(254) });
const resetBodySchema = z.object({ token: z.string().trim().min(16).max(256), newPassword: newPasswordSchema });

const sessionIdParamSchema = z.object({
  id: z.string().trim().min(1).max(128),
});

function formatZodError(err: z.ZodError): string {
  const first = err.issues[0];
  if (!first) return 'Invalid request payload.';
  const path = first.path.length > 0 ? `${first.path.join('.')}: ` : '';
  return `${path}${first.message}`;
}

function getClientIp(req: AuthenticatedRequest): string | null {
  if (req.ip) return req.ip.replace(/^::ffff:/, '');
  return req.socket?.remoteAddress?.replace(/^::ffff:/, '') ?? null;
}

export interface AuthRouterOptions {
  authRateLimit?: Partial<DistributedRateLimitOptions>;
  onUserLogout?: (userId: string) => void;
}

export function createAuthRouter(options?: AuthRouterOptions): Router {
  const router = Router();
  const authRateLimiter: RequestHandler = createAuthRateLimiter(options?.authRateLimit);

  // NEVER returns 401 so browser boot completes with zero console errors
  router.get('/me', optionalAuth, (req: AuthenticatedRequest, res) => {
    if (!req.auth) {
      res.status(200).json({
        ok: true,
        authenticated: false,
        user: null,
      });
      return;
    }

    res.status(200).json({
      ok: true,
      authenticated: true,
      user: {
        id: req.auth.user.id,
        email: req.auth.user.email,
        displayName: req.auth.user.displayName,
        role: req.auth.user.role,
        dailyTokenQuota: req.auth.user.dailyTokenQuota,
      },
    });
  });

  router.post('/register', authRateLimiter, async (req: AuthenticatedRequest, res, next) => {
    try {
      const parsed = registerBodySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: 'VALIDATION_ERROR',
          message: formatZodError(parsed.error),
        });
        return;
      }

      const db = getRequestDb(req);
      const issued = await registerUser(
        {
          email: parsed.data.email,
          password: parsed.data.password,
          displayName: parsed.data.displayName,
          userAgent: req.get('user-agent') ?? null,
          ipAddress: getClientIp(req),
        },
        db,
      );

      setSessionCookie(res, issued.sessionToken, issued.expiresAt);
      res.status(201).json({
        ok: true,
        user: issued.user,
      });
    } catch (err) {
      if (err instanceof AuthServiceError) {
        if (err.retryAfterSeconds) res.setHeader('Retry-After', String(err.retryAfterSeconds));
        res.status(err.statusCode).json({
          ok: false,
          error: err.code,
          message: err.message,
        });
        return;
      }
      next(err);
    }
  });

  router.post('/login', authRateLimiter, async (req: AuthenticatedRequest, res, next) => {
    try {
      const parsed = loginBodySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: 'VALIDATION_ERROR',
          message: formatZodError(parsed.error),
        });
        return;
      }

      const db = getRequestDb(req);
      const issued = await loginUser(
        {
          email: parsed.data.email,
          password: parsed.data.password,
          previousSessionToken: extractSessionToken(req),
          userAgent: req.get('user-agent') ?? null,
          ipAddress: getClientIp(req),
        },
        db,
      );

      setSessionCookie(res, issued.sessionToken, issued.expiresAt);
      res.status(200).json({
        ok: true,
        user: issued.user,
      });
    } catch (err) {
      if (err instanceof AuthServiceError) {
        if (err.retryAfterSeconds) res.setHeader('Retry-After', String(err.retryAfterSeconds));
        res.status(err.statusCode).json({
          ok: false,
          error: err.code,
          message: err.message,
        });
        return;
      }
      next(err);
    }
  });

  function sendValidationError(res: import('express').Response, err: z.ZodError): void {
    res.status(400).json({ ok: false, error: 'VALIDATION_ERROR', message: formatZodError(err) });
  }

  function handleAuthError(err: unknown, res: import('express').Response, next: (e?: unknown) => void): void {
    if (err instanceof AuthServiceError) {
      if (err.retryAfterSeconds) res.setHeader('Retry-After', String(err.retryAfterSeconds));
      res.status(err.statusCode).json({ ok: false, error: err.code, message: err.message });
      return;
    }
    next(err);
  }

  // Change password: revokes all sessions, rotates to a fresh one for this client.
  router.post('/password/change', requireAuth, async (req: AuthenticatedRequest, res, next) => {
    try {
      const parsed = changePasswordBodySchema.safeParse(req.body);
      if (!parsed.success) return sendValidationError(res, parsed.error);
      const issued = await changePassword(
        {
          userId: req.auth!.user.id,
          currentPassword: parsed.data.currentPassword,
          newPassword: parsed.data.newPassword,
          userAgent: req.get('user-agent') ?? null,
          ipAddress: getClientIp(req),
        },
        getRequestDb(req),
      );
      setSessionCookie(res, issued.sessionToken, issued.expiresAt);
      // Bearer clients have no cookie jar: hand them the rotated token explicitly.
      const bearer = /^Bearer\s/i.test(req.headers.authorization ?? '');
      res.status(200).json({
        ok: true,
        user: issued.user,
        ...(bearer ? { sessionToken: issued.sessionToken } : {}),
      });
    } catch (err) {
      handleAuthError(err, res, next);
    }
  });

  router.post('/password/forgot', authRateLimiter, async (req: AuthenticatedRequest, res, next) => {
    try {
      const parsed = forgotBodySchema.safeParse(req.body);
      if (!parsed.success) return sendValidationError(res, parsed.error);
      await requestPasswordReset(parsed.data.email, getRequestDb(req));
      // Same answer whether or not the account exists (no enumeration).
      res.status(202).json({ ok: true });
    } catch (err) {
      handleAuthError(err, res, next);
    }
  });

  router.post('/password/reset', authRateLimiter, async (req: AuthenticatedRequest, res, next) => {
    try {
      const parsed = resetBodySchema.safeParse(req.body);
      if (!parsed.success) return sendValidationError(res, parsed.error);
      await resetPassword(parsed.data.token, parsed.data.newPassword, getRequestDb(req));
      clearSessionCookie(res);
      res.status(200).json({ ok: true });
    } catch (err) {
      handleAuthError(err, res, next);
    }
  });

  router.post('/email/verify/request', requireAuth, authRateLimiter, async (req: AuthenticatedRequest, res, next) => {
    try {
      await requestEmailVerification(req.auth!.user.id, getRequestDb(req));
      res.status(202).json({ ok: true });
    } catch (err) {
      handleAuthError(err, res, next);
    }
  });

  router.post('/email/verify/confirm', authRateLimiter, async (req: AuthenticatedRequest, res, next) => {
    try {
      const parsed = tokenBodySchema.safeParse(req.body);
      if (!parsed.success) return sendValidationError(res, parsed.error);
      await confirmEmailVerification(parsed.data.token, getRequestDb(req));
      res.status(200).json({ ok: true });
    } catch (err) {
      handleAuthError(err, res, next);
    }
  });

  router.post('/logout', optionalAuth, async (req: AuthenticatedRequest, res, next) => {
    try {
      const token = extractSessionToken(req);
      if (token) {
        await revokeSessionByToken(token, getRequestDb(req));
      }
      if (req.auth?.user.id) {
        options?.onUserLogout?.(req.auth.user.id);
      }
      clearSessionCookie(res);
      res.status(200).json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.get('/sessions', requireAuth, async (req: AuthenticatedRequest, res, next) => {
    try {
      const sessionsList = await listUserSessions(
        req.auth!.user.id,
        req.auth!.sessionId,
        getRequestDb(req),
      );
      res.status(200).json({
        ok: true,
        sessions: sessionsList,
      });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/sessions/:id', requireAuth, async (req: AuthenticatedRequest, res, next) => {
    try {
      const parsedParams = sessionIdParamSchema.safeParse(req.params);
      if (!parsedParams.success) {
        res.status(400).json({
          ok: false,
          error: 'VALIDATION_ERROR',
          message: 'Valid session id is required.',
        });
        return;
      }

      const revoked = await revokeUserSessionById(
        req.auth!.user.id,
        parsedParams.data.id,
        getRequestDb(req),
      );

      if (!revoked) {
        res.status(404).json({
          ok: false,
          error: 'SESSION_NOT_FOUND',
          message: 'Session not found.',
        });
        return;
      }

      if (parsedParams.data.id === req.auth!.sessionId) {
        clearSessionCookie(res);
      }

      res.status(200).json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

export const authRouter = createAuthRouter();
