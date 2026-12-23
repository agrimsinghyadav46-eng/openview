import assert from 'node:assert/strict';
import test from 'node:test';
import { sql } from 'drizzle-orm';
import { createDb, runMigrations } from '../server/db/client.js';
import { conversionSql, createPartitionSql, monthlyPartitions } from './partition-ohlcv-bars.js';

test('monthlyPartitions covers each UTC month once with contiguous bounds', () => {
  const parts = monthlyPartitions(Date.UTC(2025, 10, 15), Date.UTC(2026, 1, 3));
  assert.deepEqual(parts.map((p) => p.name), [
    'ohlcv_bars_p2025_11',
    'ohlcv_bars_p2025_12',
    'ohlcv_bars_p2026_01',
    'ohlcv_bars_p2026_02',
  ]);
  for (let i = 1; i < parts.length; i += 1) assert.equal(parts[i].fromMs, parts[i - 1].toMs);
  assert.equal(parts[1].toMs, Date.UTC(2026, 0, 1));
  assert.match(createPartitionSql(parts[0]), /PARTITION OF "ohlcv_bars" FOR VALUES FROM \(\d+\) TO \(\d+\)/);
});

test('conversion SQL turns migrated ohlcv_bars into a partitioned table and keeps existing rows', async () => {
  const handle = createDb({ memory: true });
  await runMigrations(handle);
  const db = handle.db;
  try {
    const t1 = Date.UTC(2026, 10, 20);
    const t2 = Date.UTC(2026, 11, 2);
    const t3 = Date.UTC(2020, 0, 1); // outside every created partition -> default partition
    for (const t of [t1, t2, t3]) {
      await db.execute(sql`INSERT INTO ohlcv_bars (symbol, timeframe, timestamp, open, high, low, close, volume) VALUES ('AAPL','1D', ${t}, 1, 2, 0.5, 1.5, 10)`);
    }
    await db.transaction(async (tx) => {
      for (const stmt of conversionSql(monthlyPartitions(t1, Date.UTC(2027, 0, 1)))) {
        await tx.execute(sql.raw(stmt));
      }
    });
    const kind = await db.execute(sql`SELECT relkind FROM pg_class WHERE relname = 'ohlcv_bars'`);
    assert.equal(((kind as { rows: unknown[] }).rows[0] as { relkind: string }).relkind, 'p');
    const total = await db.execute(sql`SELECT count(*)::int AS n FROM ohlcv_bars`);
    assert.equal(((total as { rows: unknown[] }).rows[0] as { n: number }).n, 3);
    const inNov = await db.execute(sql`SELECT count(*)::int AS n FROM ohlcv_bars_p2026_11`);
    assert.equal(((inNov as { rows: unknown[] }).rows[0] as { n: number }).n, 1);
    const def = await db.execute(sql`SELECT count(*)::int AS n FROM ohlcv_bars_default`);
    assert.equal(((def as { rows: unknown[] }).rows[0] as { n: number }).n, 1);
    // Upserts on the primary key keep working against the partitioned parent.
    await db.execute(sql`INSERT INTO ohlcv_bars (symbol, timeframe, timestamp, open, high, low, close, volume) VALUES ('AAPL','1D', ${t1}, 9, 9, 9, 9, 9) ON CONFLICT (symbol, timeframe, timestamp) DO UPDATE SET close = excluded.close`);
    const upd = await db.execute(sql`SELECT close FROM ohlcv_bars WHERE timestamp = ${t1}`);
    assert.equal(((upd as { rows: unknown[] }).rows[0] as { close: number }).close, 9);
  } finally {
    await handle.close();
  }
});
