/**
 * PostgreSQL 16 monthly range-partitioning for `ohlcv_bars` (real PostgreSQL only).
 *
 *   DATABASE_URL=postgresql://... npx tsx scripts/partition-ohlcv-bars.ts [--dry-run] [--months-ahead=6]
 *
 * - Refuses to run without a postgres:// DATABASE_URL (PGlite dev/test keeps the plain table).
 * - Idempotent: first run converts the table; later runs only add missing future monthly partitions.
 * - Partition key is `timestamp` (bigint epoch ms), which is already part of the primary key.
 * - The original table is kept as `ohlcv_bars_unpartitioned` for rollback; drop it manually after verifying.
 * - Run migrations first (npm start does this); run again from cron monthly to pre-create partitions.
 */
import { pathToFileURL } from 'node:url';
import pg from 'pg';

const DAY_MS = 86_400_000;

export function monthStartMs(year: number, monthIndex0: number): number {
  return Date.UTC(year, monthIndex0, 1);
}

export function partitionName(year: number, monthIndex0: number): string {
  return `ohlcv_bars_p${year}_${String(monthIndex0 + 1).padStart(2, '0')}`;
}

/** Returns monthly partition specs covering [fromMs, toMs] inclusive of the months containing both ends. */
export function monthlyPartitions(fromMs: number, toMs: number): Array<{ name: string; fromMs: number; toMs: number }> {
  const start = new Date(fromMs);
  const end = new Date(toMs);
  let y = start.getUTCFullYear();
  let m = start.getUTCMonth();
  const endKey = end.getUTCFullYear() * 12 + end.getUTCMonth();
  const out: Array<{ name: string; fromMs: number; toMs: number }> = [];
  while (y * 12 + m <= endKey) {
    const ny = m === 11 ? y + 1 : y;
    const nm = m === 11 ? 0 : m + 1;
    out.push({ name: partitionName(y, m), fromMs: monthStartMs(y, m), toMs: monthStartMs(ny, nm) });
    y = ny;
    m = nm;
  }
  return out;
}

export function createPartitionSql(p: { name: string; fromMs: number; toMs: number }): string {
  return `CREATE TABLE IF NOT EXISTS "${p.name}" PARTITION OF "ohlcv_bars" FOR VALUES FROM (${p.fromMs}) TO (${p.toMs});`;
}

/** SQL that converts the plain table into a partitioned parent (run once, inside a transaction). */
export function conversionSql(partitions: Array<{ name: string; fromMs: number; toMs: number }>): string[] {
  return [
    `LOCK TABLE "ohlcv_bars" IN ACCESS EXCLUSIVE MODE;`,
    `ALTER TABLE "ohlcv_bars" RENAME TO "ohlcv_bars_unpartitioned";`,
    `ALTER TABLE "ohlcv_bars_unpartitioned" RENAME CONSTRAINT "ohlcv_bars_pk" TO "ohlcv_bars_unpartitioned_pk";`,
    `ALTER INDEX IF EXISTS "ohlcv_bars_timestamp_idx" RENAME TO "ohlcv_bars_unpartitioned_timestamp_idx";`,
    `ALTER INDEX IF EXISTS "ohlcv_bars_timeframe_ts_idx" RENAME TO "ohlcv_bars_unpartitioned_timeframe_ts_idx";`,
    `CREATE TABLE "ohlcv_bars" (
  "symbol" text NOT NULL,
  "timeframe" text NOT NULL,
  "timestamp" bigint NOT NULL,
  "open" double precision NOT NULL,
  "high" double precision NOT NULL,
  "low" double precision NOT NULL,
  "close" double precision NOT NULL,
  "volume" double precision NOT NULL,
  "source" text DEFAULT 'live' NOT NULL,
  CONSTRAINT "ohlcv_bars_pk" PRIMARY KEY ("symbol","timeframe","timestamp")
) PARTITION BY RANGE ("timestamp");`,
    `CREATE INDEX "ohlcv_bars_timestamp_idx" ON "ohlcv_bars" ("timestamp");`,
    `CREATE INDEX "ohlcv_bars_timeframe_ts_idx" ON "ohlcv_bars" ("timeframe","timestamp");`,
    `CREATE TABLE "ohlcv_bars_default" PARTITION OF "ohlcv_bars" DEFAULT;`,
    ...partitions.map(createPartitionSql),
    `INSERT INTO "ohlcv_bars" SELECT "symbol","timeframe","timestamp","open","high","low","close","volume","source" FROM "ohlcv_bars_unpartitioned";`,
  ];
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const monthsAhead = Math.max(1, Number(args.find((a) => a.startsWith('--months-ahead='))?.split('=')[1] ?? 6));
  const url = process.env.DATABASE_URL?.trim() ?? '';
  if (!/^postgres(ql)?:\/\//i.test(url)) {
    console.error('DATABASE_URL must be a postgresql:// URL. Partitioning is for real PostgreSQL only (PGlite is unsupported).');
    process.exit(2);
  }
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const ver = Number((await client.query('SHOW server_version_num')).rows[0].server_version_num);
    if (ver < 140000) throw new Error(`PostgreSQL 14+ required (16 recommended); got ${ver}.`);
    const rel = await client.query(
      `SELECT c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relname = 'ohlcv_bars' AND n.nspname = current_schema()`,
    );
    if (rel.rowCount === 0) throw new Error('Table ohlcv_bars not found. Run migrations first.');
    const partitioned = rel.rows[0].relkind === 'p';

    const bounds = partitioned
      ? { min: null, max: null }
      : (await client.query('SELECT min("timestamp") AS min, max("timestamp") AS max FROM "ohlcv_bars"')).rows[0];
    const now = Date.now();
    const from = bounds.min != null ? Number(bounds.min) : now;
    const nowDate = new Date(now);
    const to = Math.max(
      bounds.max != null ? Number(bounds.max) : now,
      monthStartMs(nowDate.getUTCFullYear(), nowDate.getUTCMonth() + monthsAhead) + DAY_MS,
    );
    const parts = monthlyPartitions(partitioned ? now : from, to);
    const statements = partitioned ? parts.map(createPartitionSql) : conversionSql(parts);

    if (dryRun) {
      console.log(['BEGIN;', ...statements, 'COMMIT;'].join('\n'));
      return;
    }
    await client.query('BEGIN');
    try {
      for (const s of statements) await client.query(s);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
    console.log(
      partitioned
        ? `Ensured ${parts.length} monthly partitions.`
        : `Converted ohlcv_bars to ${parts.length} monthly partitions + default. Old table kept as ohlcv_bars_unpartitioned.`,
    );
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
