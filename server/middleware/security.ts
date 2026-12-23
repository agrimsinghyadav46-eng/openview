import cors, { type CorsOptions } from 'cors';
import type { RequestHandler } from 'express';
import helmet from 'helmet';

export interface SecurityMiddlewareOptions {
  isProduction?: boolean;
  corsOrigins?: string[];
}

const DEFAULT_DEV_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
];

function normalizeOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

export function resolveAllowedCorsOrigins(options?: SecurityMiddlewareOptions): Set<string> {
  const isProd = options?.isProduction ?? process.env.NODE_ENV === 'production';
  const origins = new Set<string>();

  if (options?.corsOrigins && options.corsOrigins.length > 0) {
    for (const raw of options.corsOrigins) {
      const normalized = normalizeOrigin(raw);
      if (normalized) origins.add(normalized);
    }
  }

  const envSources = [
    process.env.CORS_ORIGINS,
    process.env.CORS_ORIGIN,
    process.env.APP_URL,
  ];
  for (const source of envSources) {
    if (!source) continue;
    for (const part of source.split(',')) {
      const normalized = normalizeOrigin(part);
      if (normalized) origins.add(normalized);
    }
  }

  if (!isProd && origins.size === 0) {
    for (const devOrigin of DEFAULT_DEV_ORIGINS) {
      origins.add(devOrigin);
    }
  } else if (!isProd) {
    for (const devOrigin of DEFAULT_DEV_ORIGINS) {
      origins.add(devOrigin);
    }
  }

  return origins;
}

export function createHelmetMiddleware(options?: SecurityMiddlewareOptions): RequestHandler {
  const isProd = options?.isProduction ?? process.env.NODE_ENV === 'production';

  if (isProd) {
    return helmet({
      // Strict production CSP: no inline/eval script, same-origin API/SSE/WS only, no plugins,
      // no framing, HTTPS upgrade. Google Fonts is the only third-party origin (index.html).
      // shortcut: style-src keeps 'unsafe-inline' (React style props + chart libs inject styles);
      // move to nonces/hashes once the UI stops inline styling.
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          defaultSrc: ["'none'"],
          scriptSrc: ["'self'"],
          scriptSrcAttr: ["'none'"],
          styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
          imgSrc: ["'self'", 'data:', 'blob:'],
          fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com'],
          connectSrc: ["'self'"],
          workerSrc: ["'self'", 'blob:'],
          manifestSrc: ["'self'"],
          mediaSrc: ["'self'"],
          frameSrc: ["'none'"],
          objectSrc: ["'none'"],
          frameAncestors: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
          upgradeInsecureRequests: [],
        },
      },
      crossOriginOpenerPolicy: { policy: 'same-origin' },
      crossOriginResourcePolicy: { policy: 'same-origin' },
      frameguard: { action: 'deny' },
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
      crossOriginEmbedderPolicy: false,
      hsts: {
        maxAge: 31_536_000,
        includeSubDomains: true,
      },
    });
  }

  // Dev & test: keep security headers active while relaxing CSP for Vite HMR & inline scripts
  return helmet({
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:', 'http:', 'https:'],
        fontSrc: ["'self'", 'data:', 'http:', 'https:'],
        connectSrc: ["'self'", 'ws:', 'wss:', 'http:', 'https:'],
        workerSrc: ["'self'", 'blob:'],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
    frameguard: { action: 'deny' },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    crossOriginEmbedderPolicy: false,
    hsts: false,
  });
}

export function createCorsMiddleware(options?: SecurityMiddlewareOptions): RequestHandler {
  const allowedOrigins = resolveAllowedCorsOrigins(options);

  const corsOptions: CorsOptions = {
    origin(origin, callback) {
      // Allow same-origin / server-to-server requests that omit Origin header
      if (!origin) {
        callback(null, true);
        return;
      }
      const normalized = normalizeOrigin(origin);
      if (normalized && allowedOrigins.has(normalized)) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-Id', 'Idempotency-Key'],
    exposedHeaders: [
      'X-Request-Id',
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'X-RateLimit-Reset',
      'Retry-After',
    ],
    maxAge: 600,
  };

  return cors(corsOptions);
}
