import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import pino, { type Logger } from 'pino';
import { pinoHttp, type HttpLogger } from 'pino-http';
import { redactSecretsForLogs } from '../security/cryptoEnvelope.js';

export const REQUEST_ID_HEADER = 'x-request-id';

const SAFE_REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{4,64}$/;

const PINO_REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'req.headers["proxy-authorization"]',
  'res.headers["set-cookie"]',
  '*.password',
  '*.passwordHash',
  '*.apiKey',
  '*.apiSecret',
  '*.secret',
  '*.token',
  '*.sessionToken',
  '*.tokenHash',
  '*.credentialsJson',
  '*.encryptedSecret',
  '*.wrappedDek',
];

function resolveLogLevel(): string {
  if (process.env.LOG_LEVEL?.trim()) {
    return process.env.LOG_LEVEL.trim();
  }
  if (process.env.NODE_ENV === 'test') {
    return 'silent';
  }
  return 'info';
}

export function createLogger(options?: { level?: string }): Logger {
  return pino({
    level: options?.level ?? resolveLogLevel(),
    redact: {
      paths: PINO_REDACT_PATHS,
      censor: '[REDACTED]',
    },
    serializers: {
      err: (err) => redactSecretsForLogs(pino.stdSerializers.err(err)),
      error: (err) =>
        err instanceof Error
          ? redactSecretsForLogs(pino.stdSerializers.err(err))
          : redactSecretsForLogs(err),
    },
    formatters: {
      log(object) {
        return redactSecretsForLogs(object) as Record<string, unknown>;
      },
    },
    base: {
      service: 'tv-ultra-api',
    },
  });
}

export const logger: Logger = createLogger();

export function resolveRequestId(req: Request): string {
  const existing = (req as Request & { id?: unknown }).id;
  if (typeof existing === 'string' && SAFE_REQUEST_ID_PATTERN.test(existing)) {
    return existing;
  }
  const incoming = req.headers[REQUEST_ID_HEADER];
  if (typeof incoming === 'string' && SAFE_REQUEST_ID_PATTERN.test(incoming.trim())) {
    return incoming.trim();
  }
  return crypto.randomUUID();
}

export function requestIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const requestId = resolveRequestId(req);
  (req as Request & { id?: string }).id = requestId;
  res.setHeader(REQUEST_ID_HEADER, requestId);
  next();
}

export function createHttpLoggerMiddleware(customLogger?: Logger): HttpLogger {
  return pinoHttp({
    logger: customLogger ?? logger,
    genReqId(req, res) {
      const id = resolveRequestId(req as Request);
      if (!res.getHeader(REQUEST_ID_HEADER)) {
        res.setHeader(REQUEST_ID_HEADER, id);
      }
      return id;
    },
    customProps(req) {
      const authReq = req as Request & {
        auth?: { user?: { id: string; role: string }; sessionId?: string };
      };
      return {
        requestId: (req as Request & { id?: string }).id,
        ...(authReq.auth?.user
          ? {
              userId: authReq.auth.user.id,
              userRole: authReq.auth.user.role,
            }
          : {}),
      };
    },
    customLogLevel(_req, res, err) {
      if (err || res.statusCode >= 500) return 'error';
      if (res.statusCode >= 400) return 'warn';
      return 'info';
    },
    autoLogging: {
      ignore(req) {
        const url = req.url || '';
        return url === '/healthz' || url === '/readyz';
      },
    },
  });
}
