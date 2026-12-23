import crypto from 'node:crypto';
import type { Request, RequestHandler, Response } from 'express';
import { resolveAllowedCorsOrigins, type SecurityMiddlewareOptions } from './security.js';

/**
 * CSRF defense-in-depth for cookie-authenticated state-changing requests.
 *
 * Layer 1 — strict Origin/Referer validation: any unsafe request that carries an
 * Origin (or Referer) must match the CORS allowlist or be same-origin, otherwise
 * it is rejected with 403. Cross-site browser attacks always send Origin/Referer
 * on cross-origin POST/PUT/PATCH/DELETE.
 *
 * Layer 2 — double-submit token: when the client holds the `tv_ultra_csrf`
 * cookie (lazily minted on any /api response, SameSite=Strict, NOT HttpOnly so
 * the SPA can read it), every unsafe request must echo its value in the
 * `X-CSRF-Token` header. An attacker page cannot read the cookie to forge the
 * header, and SameSite=Strict prevents the cookie from even being sent on a
 * cross-site request.
 *
 * Exemptions:
 *  - `Authorization: Bearer ...` requests: API clients do not ride ambient
 *    cookie credentials, so CSRF does not apply to them.
 *  - Safe methods (GET/HEAD/OPTIONS).
 *  - Public unauthenticated auth endpoints (login/register/me) which are
 *    protected by rate limiting instead (login-CSRF is out of scope here).
 */

export const CSRF_COOKIE_NAME = 'tv_ultra_csrf';
export const CSRF_HEADER_NAME = 'x-csrf-token';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Public auth endpoints exempt from CSRF checks (no ambient credential to ride). */
const CSRF_EXEMPT_PATH_PREFIXES = [
  '/api/auth/login',
  '/api/auth/register',
  '/api/auth/me',
  // Single-use emailed token is the credential; no ambient cookie involved.
  '/api/auth/password/forgot',
  '/api/auth/password/reset',
  '/api/auth/email/verify/confirm',
];

export interface CsrfMiddlewareOptions extends SecurityMiddlewareOptions {
  /** Test hook: mint deterministic tokens. */
  mintToken?: () => string;
}

export function mintCsrfToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function isUnsafeMethod(method: string): boolean {
  return UNSAFE_METHODS.has(method.toUpperCase());
}

function isExemptPath(pathname: string): boolean {
  return CSRF_EXEMPT_PATH_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

function hasBearerAuthorization(req: Request): boolean {
  const header = req.headers.authorization;
  return typeof header === 'string' && /^Bearer\s+\S+/i.test(header.trim());
}

function normalizeOrigin(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

function refererToOrigin(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).origin.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Derive the request's own origin candidates (http and https variants of the
 * Host / X-Forwarded-Host header) so same-origin requests never need to be on
 * the static CORS allowlist.
 */
function sameOriginCandidates(req: Request): Set<string> {
  const forwardedHost = req.headers['x-forwarded-host'];
  const host = (Array.isArray(forwardedHost) ? forwardedHost[0] : forwardedHost) ?? req.headers.host;
  const forwardedProto = req.headers['x-forwarded-proto'];
  const proto =
    (Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto)?.split(',')[0]?.trim();
  const candidates = new Set<string>();
  if (!host || typeof host !== 'string') return candidates;
  for (const scheme of proto === 'https' ? ['https'] : ['http', 'https']) {
    candidates.add(`${scheme}://${host.toLowerCase()}`);
  }
  return candidates;
}

function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function rejectCsrf(res: Response, code: string, message: string): void {
  if (res.headersSent) return;
  res.status(403).json({
    ok: false,
    error: code,
    message,
  });
}

/**
 * Create the CSRF middleware. Mount it on `/api` AFTER cookie parsing and
 * BEFORE the routers.
 */
export function createCsrfMiddleware(options?: CsrfMiddlewareOptions): RequestHandler {
  const allowedOrigins = resolveAllowedCorsOrigins(options);
  const mint = options?.mintToken ?? mintCsrfToken;
  const isProduction = options?.isProduction ?? process.env.NODE_ENV === 'production';

  return function csrfMiddleware(req, res, next): void {
    const method = req.method.toUpperCase();
    const pathname = (req.baseUrl ?? '') + (req.path ?? '');

    // Lazily ensure every /api response carries a CSRF cookie the SPA can read.
    const currentCookie = (req.cookies as Record<string, unknown> | undefined)?.[
      CSRF_COOKIE_NAME
    ];
    if (typeof currentCookie !== 'string' || !currentCookie) {
      const token = mint();
      res.cookie(CSRF_COOKIE_NAME, token, {
        httpOnly: false, // double-submit: the SPA must be able to read it
        sameSite: 'strict',
        secure: isProduction,
        path: '/',
        maxAge: 1000 * 60 * 60 * 24 * 14, // 14 days, rolling with each mint
      });
      // Requests without the cookie cannot be verified this round-trip;
      // the minted cookie enforces layer 2 from the next request onward.
    }

    if (SAFE_METHODS.has(method) || isExemptPath(pathname)) {
      next();
      return;
    }

    // Bearer API clients never ride ambient cookie credentials.
    if (hasBearerAuthorization(req)) {
      next();
      return;
    }

    // Layer 1: strict Origin/Referer validation (when the browser sends one).
    const originHeader = normalizeOrigin(
      typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
    );
    const refererOrigin = refererToOrigin(
      typeof req.headers.referer === 'string' ? req.headers.referer : undefined,
    );

    for (const declared of [originHeader, refererOrigin]) {
      if (!declared) continue;
      const sameOrigin = sameOriginCandidates(req).has(declared);
      if (!sameOrigin && !allowedOrigins.has(declared)) {
        rejectCsrf(
          res,
          'CSRF_ORIGIN_REJECTED',
          'Request origin is not allowed for state-changing operations.',
        );
        return;
      }
    }

    // Layer 2: double-submit token when the CSRF cookie is present.
    if (typeof currentCookie === 'string' && currentCookie.length > 0) {
      const headerToken = req.headers[CSRF_HEADER_NAME];
      const headerValue = Array.isArray(headerToken) ? headerToken[0] : headerToken;
      if (typeof headerValue !== 'string' || !timingSafeEqualStrings(headerValue, currentCookie)) {
        rejectCsrf(
          res,
          'CSRF_TOKEN_INVALID',
          'Missing or invalid CSRF token for cookie-authenticated request.',
        );
        return;
      }
    }

    next();
  };
}
