import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import {
  drizzle as drizzleNodePg,
  type NodePgDatabase,
} from 'drizzle-orm/node-postgres';
import { migrate as migrateNodePg } from 'drizzle-orm/node-postgres/migrator';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import {
  drizzle as drizzlePglite,
  type PgliteDatabase,
} from 'drizzle-orm/pglite';
import { migrate as migratePglite } from 'drizzle-orm/pglite/migrator';
import pg from 'pg';
import * as schema from './schema.js';

export type DbDriverKind = 'postgres' | 'pglite';

/**
 * Unified Drizzle PostgreSQL database type compatible with both
 * node-postgres (production PostgreSQL) and PGlite (local/test PostgreSQL).
 */
export type AppDb = PgDatabase<PgQueryResultHKT, typeof schema>;
export type AppTx = Parameters<Parameters<AppDb['transaction']>[0]>[0];

export interface CreateDbOptions {
  /** Explicit PostgreSQL connection URL (overrides process.env.DATABASE_URL). */
  databaseUrl?: string;
  /** Explicit PGlite persistence directory (overrides process.env.PGLITE_DATA_DIR). */
  dataDir?: string;
  /** Force ephemeral in-memory PGlite (`memory://`), ideal for integration tests. */
  memory?: boolean;
  /** Max pg.Pool connections when using node-postgres (default: 20). */
  maxPoolSize?: number;
  /** Optional TLS configuration for production PostgreSQL connections. */
  ssl?: boolean | { rejectUnauthorized?: boolean };
  /** Enable Drizzle SQL query logging. */
  logger?: boolean;
}

export interface DbHealthStatus {
  ok: boolean;
  driver: DbDriverKind;
  location: string;
  latencyMs: number;
  error?: string;
}

export interface DbHandle {
  readonly driver: DbDriverKind;
  readonly location: string;
  readonly db: AppDb;
  readonly pglite?: PGlite;
  readonly pool?: pg.Pool;
  migrate(migrationsFolder?: string): Promise<void>;
  healthCheck(): Promise<DbHealthStatus>;
  close(): Promise<void>;
}

export const DEFAULT_MIGRATIONS_FOLDER = fileURLToPath(
  new URL('./migrations', import.meta.url),
);

let singletonHandle: DbHandle | null = null;

function formatSafePgLocation(connectionString: string): string {
  try {
    const parsed = new URL(connectionString);
    const host = parsed.hostname || 'localhost';
    const port = parsed.port || '5432';
    const database = parsed.pathname.replace(/^\/+/, '') || 'postgres';
    return `postgresql://${host}:${port}/${database}`;
  } catch {
    return 'postgresql://<configured>';
  }
}

function createPostgresHandle(
  connectionString: string,
  opts?: CreateDbOptions,
): DbHandle {
  const location = formatSafePgLocation(connectionString);
  const pool = new pg.Pool({
    connectionString,
    max: opts?.maxPoolSize ?? 20,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ...(opts?.ssl !== undefined ? { ssl: opts.ssl } : {}),
  });

  // Prevent unhandled error events from idle PostgreSQL clients from crashing the process
  pool.on('error', () => {
    // Callers observe failures via query/healthCheck errors
  });

  const pgDb: NodePgDatabase<typeof schema> = drizzleNodePg(pool, {
    schema,
    logger: opts?.logger ?? false,
  });
  let closed = false;

  return {
    driver: 'postgres',
    location,
    db: pgDb as unknown as AppDb,
    pool,
    async migrate(migrationsFolder = DEFAULT_MIGRATIONS_FOLDER): Promise<void> {
      if (closed) throw new Error('Cannot migrate a closed database handle.');
      await migrateNodePg(pgDb, { migrationsFolder });
    },
    async healthCheck(): Promise<DbHealthStatus> {
      const started = performance.now();
      if (closed) {
        return {
          ok: false,
          driver: 'postgres',
          location,
          latencyMs: 0,
          error: 'Database pool is closed.',
        };
      }
      try {
        await pgDb.execute(sql`SELECT 1 AS ok`);
        return {
          ok: true,
          driver: 'postgres',
          location,
          latencyMs: Math.round((performance.now() - started) * 100) / 100,
        };
      } catch (err) {
        return {
          ok: false,
          driver: 'postgres',
          location,
          latencyMs: Math.round((performance.now() - started) * 100) / 100,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await withTimeout(pool.end(), DB_CLOSE_TIMEOUT_MS, 'pg pool close');
    },
  };
}

/** Max time to wait for a database to close during shutdown. */
export const DB_CLOSE_TIMEOUT_MS = 5_000;

/** Rejects if promise has not settled after ms. */
export async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(` timed out after ${ms} ms`)), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Plain-language startup error for a database that cannot be opened (names the folder and the fix). */
export function describeDbOpenFailure(location: string, err: unknown): string {
  const reason = err instanceof Error ? err.message : String(err);
  if (location.startsWith('postgres') || location === 'memory://') {
    return `Database could not be opened (${location}): ${reason}`;
  }
  return (
    `Database could not be opened. Data folder: ${location}. Reason: ${reason}. `
    + 'The folder may be damaged (for example after the app was killed). To recover: stop the app, '
    + 'then either restore the folder from a backup, or move it aside (rename it) so the app starts with a new empty database. '
    + 'Nothing was changed or deleted.'
  );
}

function createPgliteHandle(
  target: 'memory://' | string,
  opts?: CreateDbOptions,
): DbHandle {
  let location: string;
  let pglite: PGlite;

  if (target === 'memory://') {
    location = 'memory://';
    pglite = new PGlite('memory://');
  } else {
    const resolvedDir = path.resolve(target);
    fs.mkdirSync(resolvedDir, { recursive: true });
    location = resolvedDir;
    pglite = new PGlite(resolvedDir);
  }

  const pgliteDb: PgliteDatabase<typeof schema> = drizzlePglite(pglite, {
    schema,
    logger: opts?.logger ?? false,
  });
  let closed = false;

  return {
    driver: 'pglite',
    location,
    db: pgliteDb as unknown as AppDb,
    pglite,
    async migrate(migrationsFolder = DEFAULT_MIGRATIONS_FOLDER): Promise<void> {
      if (closed) throw new Error('Cannot migrate a closed database handle.');
      await pglite.waitReady;
      await migratePglite(pgliteDb, { migrationsFolder });
    },
    async healthCheck(): Promise<DbHealthStatus> {
      const started = performance.now();
      if (closed) {
        return {
          ok: false,
          driver: 'pglite',
          location,
          latencyMs: 0,
          error: 'PGlite instance is closed.',
        };
      }
      try {
        await pglite.waitReady;
        await pgliteDb.execute(sql`SELECT 1 AS ok`);
        return {
          ok: true,
          driver: 'pglite',
          location,
          latencyMs: Math.round((performance.now() - started) * 100) / 100,
        };
      } catch (err) {
        return {
          ok: false,
          driver: 'pglite',
          location,
          latencyMs: Math.round((performance.now() - started) * 100) / 100,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await withTimeout(
        pglite.waitReady.then(() => pglite.close()),
        DB_CLOSE_TIMEOUT_MS,
        'PGlite close',
      );
    },
  };
}

/**
 * Creates a new PostgreSQL database handle:
 * - `{ memory: true }` -> ephemeral PGlite (`memory://`)
 * - `{ dataDir: '...' }` -> disk-persisted PGlite at `dataDir`
 * - `{ databaseUrl: '...' }` -> node-postgres `pg.Pool`
 * - Default (no explicit overrides):
 *   1. `process.env.PGLITE_MEMORY === 'true'` -> PGlite `memory://`
 *   2. `process.env.DATABASE_URL` non-empty -> node-postgres `pg.Pool`
 *   3. Otherwise -> disk-persisted PGlite at `PGLITE_DATA_DIR` or `./data/pglite`
 */
export function createDb(opts?: CreateDbOptions): DbHandle {
  if (opts?.memory === true) {
    return createPgliteHandle('memory://', opts);
  }

  if (opts?.databaseUrl?.trim()) {
    return createPostgresHandle(opts.databaseUrl.trim(), opts);
  }

  if (opts?.dataDir?.trim()) {
    return createPgliteHandle(opts.dataDir.trim(), opts);
  }

  const envMemory = process.env.PGLITE_MEMORY?.trim().toLowerCase() === 'true';
  if (envMemory) {
    return createPgliteHandle('memory://', opts);
  }

  const envDatabaseUrl = process.env.DATABASE_URL?.trim();
  if (envDatabaseUrl) {
    return createPostgresHandle(envDatabaseUrl, opts);
  }

  const defaultDataDir =
    process.env.PGLITE_DATA_DIR?.trim() ||
    path.resolve(process.cwd(), 'data', 'pglite');
  return createPgliteHandle(defaultDataDir, opts);
}

/** Returns (and lazily initializes) the process-wide default DbHandle. */
export function getDbHandle(): DbHandle {
  if (!singletonHandle) {
    singletonHandle = createDb();
  }
  return singletonHandle;
}

/** Returns the process-wide default Drizzle database instance (`AppDb`). */
export function getDb(): AppDb {
  return getDbHandle().db;
}

/** Replaces the default singleton handle (useful for injecting an isolated in-memory DB in tests). */
export function setDefaultDbHandle(handle: DbHandle | null): void {
  singletonHandle = handle;
}

/** Runs versioned Drizzle SQL migrations against the provided handle or default singleton. */
export async function runMigrations(
  handle?: DbHandle,
  migrationsFolder = DEFAULT_MIGRATIONS_FOLDER,
): Promise<void> {
  const target = handle ?? getDbHandle();
  await target.migrate(migrationsFolder);
}

/** Checks PostgreSQL / PGlite connectivity and returns latency telemetry. */
export async function checkDbHealth(handle?: DbHandle): Promise<DbHealthStatus> {
  const target = handle ?? getDbHandle();
  return target.healthCheck();
}

/** Closes the provided database handle, or closes and clears the default singleton handle. */
export async function closeDb(handle?: DbHandle): Promise<void> {
  if (handle) {
    await handle.close();
    if (singletonHandle === handle) {
      singletonHandle = null;
    }
    return;
  }

  if (singletonHandle) {
    const active = singletonHandle;
    singletonHandle = null;
    await active.close();
  }
}

export { schema };
