import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './server/app.js';
import { closeCacheBus, getCacheBus } from './server/cache/redisBus.js';
import {
  DEFAULT_MIGRATIONS_FOLDER,
  closeDb,
  describeDbOpenFailure,
  getDbHandle,
  runMigrations,
} from './server/db/client.js';
import { startMarketFeedHub, stopMarketFeedHub } from './server/market/feedHub.js';
import { logger } from './server/middleware/logger.js';
import { closeAllTrackedUserMarketStreams } from './server/routes/market.js';
import { closeAllTrackedNotificationStreams } from './server/routes/notifications.js';
import { terminateAllSandboxWorkers } from './server/sandbox/sandboxRunner.js';
import { assertEncryptionReady } from './server/security/cryptoEnvelope.js';
import { closeAllMarketStreams } from './server/services/marketStream.js';
import {
  startBackgroundWorkers,
  stopBackgroundWorkers,
} from './server/workers/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';

function resolveMigrationsFolder(): string {
  const candidates = [
    DEFAULT_MIGRATIONS_FOLDER,
    path.resolve(process.cwd(), 'server', 'db', 'migrations'),
    path.resolve(__dirname, '..', 'server', 'db', 'migrations'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return DEFAULT_MIGRATIONS_FOLDER;
}

function resolveStaticDistDir(): string {
  const cwdDist = path.resolve(process.cwd(), 'dist');
  if (fs.existsSync(cwdDist)) {
    return cwdDist;
  }
  const parentDist = path.resolve(__dirname, '..', 'dist');
  if (fs.existsSync(parentDist)) {
    return parentDist;
  }
  return cwdDist;
}

async function startServer() {
  // 1. Fail-fast verification of AES-256-GCM envelope encryption key
  const { keyId } = assertEncryptionReady();
  logger.info({ keyId, env: isProduction ? 'production' : 'development' }, 'Envelope encryption ready');

  // 2. Initialize PostgreSQL / PGlite and apply versioned SQL migrations on boot
  const migrationsFolder = resolveMigrationsFolder();
  let dbHandle: ReturnType<typeof getDbHandle>;
  try {
    dbHandle = getDbHandle();
    await runMigrations(dbHandle, migrationsFolder);
  } catch (err) {
    const location = process.env.DATABASE_URL?.trim()
      ? 'postgres (DATABASE_URL)'
      : process.env.PGLITE_DATA_DIR?.trim() || path.resolve(process.cwd(), 'data', 'pglite');
    logger.fatal({ err, location }, describeDbOpenFailure(location, err));
    process.exit(1);
  }
  logger.info(
    { driver: dbHandle.driver, location: dbHandle.location, migrationsFolder },
    'Database migrations applied',
  );

  // 3. Initialize CacheBus (Redis when REDIS_URL set, in-memory fallback otherwise)
  const cacheBus = getCacheBus();
  logger.info({ cacheMode: cacheBus.mode }, 'CacheBus initialized');

  // 3b. Start MarketFeedHub (skips external outbound WS sockets when DISABLE_LIVE_FEEDS=true or NODE_ENV=test)
  const disableLiveFeeds =
    process.env.DISABLE_LIVE_FEEDS?.trim().toLowerCase() === 'true' ||
    process.env.NODE_ENV === 'test';
  const marketFeedHub = await startMarketFeedHub({
    db: dbHandle.db,
    cacheBus,
  });
  logger.info(
    { liveFeedsEnabled: !disableLiveFeeds, running: marketFeedHub.isRunning() },
    disableLiveFeeds
      ? 'MarketFeedHub initialized with external live sockets disabled'
      : 'MarketFeedHub started',
  );

  // 4. Construct hardened Express application
  const app = createApp({
    dbHandle,
    cacheBus,
    isProduction,
  });
  app.locals.marketFeedHub = marketFeedHub;

  // 5. Attach frontend serving (Vite HMR middleware in dev, compiled dist/ SPA in prod)
  let devViteServer: { close: () => Promise<void> } | null = null;
  if (!isProduction) {
    const viteModuleName = 'vite';
    const { createServer: createViteServer } = await import(viteModuleName);
    const vite = await createViteServer({
      server: { middlewareMode: true, allowedHosts: true },
      appType: 'spa',
    });
    devViteServer = vite;
    app.use(vite.middlewares);
  } else {
    const distDir = resolveStaticDistDir();
    if (fs.existsSync(distDir)) {
      app.use(
        express.static(distDir, {
          maxAge: '1h',
          index: false,
          setHeaders(res, filePath) {
            if (filePath.includes(`${path.sep}assets${path.sep}`)) {
              res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
            }
          },
        }),
      );
      app.get(/^(?!\/(?:api|healthz|readyz)(?:\/|$)).*/, (_req, res) => {
        res.setHeader('Cache-Control', 'no-cache');
        res.sendFile(path.join(distDir, 'index.html'));
      });
      logger.info({ distDir }, 'Serving compiled production frontend assets');
    } else {
      logger.warn({ distDir }, 'Production dist/ directory not found; serving API routes only');
    }
  }

  const disableWorkers =
    process.env.DISABLE_WORKERS?.trim().toLowerCase() === 'true' ||
    process.env.NODE_ENV === 'test';
  if (!disableWorkers) {
    await startBackgroundWorkers({
      db: dbHandle.db,
      cacheBus,
    });
  } else {
    logger.info('24/7 background workers skipped (DISABLE_WORKERS=true or NODE_ENV=test)');
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    logger.info(
      { port: PORT, env: isProduction ? 'production' : 'development' },
      `TV Ultra server listening on http://0.0.0.0:${PORT}`,
    );
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Graceful shutdown initiated');

    // Safety timer so a hung connection never blocks Cloud Run/container termination indefinitely
    const forceExitTimer = setTimeout(() => {
      logger.error('Graceful shutdown timed out; forcing exit');
      process.exit(1);
    }, 10_000);
    forceExitTimer.unref();

    try {
      // 1. Stop background workers & terminate any in-flight strategy sandbox worker threads
      await Promise.allSettled([
        stopBackgroundWorkers(),
        terminateAllSandboxWorkers(),
      ]);

      // 2. Drain live SSE / WebSocket streams and outbound market feeds before closing HTTP server
      closeAllTrackedNotificationStreams();
      closeAllTrackedUserMarketStreams();
      closeAllMarketStreams();
      await stopMarketFeedHub();

      if (devViteServer) {
        await devViteServer.close();
      }

      // 3. Stop accepting new HTTP connections and drain existing ones cleanly
      await new Promise<void>((resolve) => {
        const forceCloseSockets = setTimeout(() => {
          server.closeAllConnections?.();
          resolve();
        }, 5_000);
        forceCloseSockets.unref();

        server.close(() => {
          clearTimeout(forceCloseSockets);
          resolve();
        });
        server.closeIdleConnections?.();
      });

      // 4. Close Redis / CacheBus and PostgreSQL / PGlite pool
      await closeCacheBus(cacheBus);
      await closeDb(dbHandle);

      clearTimeout(forceExitTimer);
      logger.info('Graceful shutdown complete');
      process.exit(0);
    } catch (err) {
      logger.error({ err }, 'Error during graceful shutdown');
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  // Windows: Ctrl+Break and closing the console window.
  process.on('SIGBREAK', () => {
    void shutdown('SIGBREAK');
  });
  process.on('SIGHUP', () => {
    void shutdown('SIGHUP');
  });
}

startServer().catch((err) => {
  logger.fatal({ err }, 'Failed to start TV Ultra server');
  process.exit(1);
});
