import assert from 'node:assert/strict';
import test from 'node:test';
import { count } from 'drizzle-orm';
import { createDb, runMigrations } from '../db/client.js';
import { alertEvents, alerts, heatmapSnapshots, sessions } from '../db/schema.js';
import { registerUser } from '../services/authService.js';
import { RetentionWorker, loadRetentionConfig } from './retentionWorker.js';

const DAY = 86_400_000;

test('loadRetentionConfig reads env with safe defaults and ignores invalid values', () => {
  const d = loadRetentionConfig({});
  assert.deepEqual(d, { enabled: true, intervalMs: 3_600_000, sessionsGraceDays: 7, heatmapDays: 7, alertEventsDays: 90 });
  const c = loadRetentionConfig({
    RETENTION_ENABLED: 'false',
    RETENTION_ALERT_EVENTS_DAYS: '30',
    RETENTION_HEATMAP_DAYS: 'abc',
    RETENTION_INTERVAL_MS: '-5',
  });
  assert.equal(c.enabled, false);
  assert.equal(c.alertEventsDays, 30);
  assert.equal(c.heatmapDays, 7);
  assert.equal(c.intervalMs, 3_600_000);
});

test('RetentionWorker purges expired sessions, old heatmap snapshots and old alert events only', async () => {
  const handle = createDb({ memory: true });
  await runMigrations(handle);
  const db = handle.db;
  try {
    const now = Date.now();
    const { user } = await registerUser({ email: 'ret@tvultra.test', password: 'StrongPassword!123', displayName: 'Ret' }, db);
    const at = (days: number) => new Date(now + days * DAY);
    const baseSession = { userId: user.id, absoluteExpiresAt: at(30) };
    const before = (await db.select({ n: count() }).from(sessions))[0].n;
    await db.insert(sessions).values([
      { ...baseSession, tokenHash: 'live', expiresAt: at(5) },
      { ...baseSession, tokenHash: 'expired-recent', expiresAt: at(-1) },
      { ...baseSession, tokenHash: 'expired-old', expiresAt: at(-10) },
      { ...baseSession, tokenHash: 'revoked-old', expiresAt: at(5), revokedAt: at(-9) },
      { ...baseSession, tokenHash: 'revoked-recent', expiresAt: at(5), revokedAt: at(-1) },
    ]);

    await db.insert(heatmapSnapshots).values(
      [-30, -20, -10, -9, -1, 0].map((d) => ({ capturedAt: at(d), payload: {}, feedHealth: {} })),
    );

    const [alert] = await db
      .insert(alerts)
      .values({ userId: user.id, symbol: 'AAPL', kind: 'price_above' })
      .returning();
    await db.insert(alertEvents).values(
      [-200, -100, -91, -89, -1].map((d) => ({ alertId: alert.id, userId: user.id, symbol: 'AAPL', message: `m${d}`, createdAt: at(d) })),
    );

    const worker = new RetentionWorker({ db, enabled: true, intervalMs: 0 });
    const result = await worker.sweep();
    assert.equal(result.sessionsDeleted, 2);
    assert.equal((await db.select({ n: count() }).from(sessions))[0].n, before + 3);
    // Older than 7 days: -30,-20,-10,-9 qualify, but the 3 newest (-1, 0, -9) are always kept -> only -30,-20,-10 go.
    assert.equal(result.heatmapSnapshotsDeleted, 3);
    assert.equal((await db.select({ n: count() }).from(heatmapSnapshots))[0].n, 3);
    assert.equal(result.alertEventsDeleted, 3);
    assert.equal((await db.select({ n: count() }).from(alertEvents))[0].n, 2);

    assert.equal(worker.getHealth().sweepsCompleted, 1);
    const again = await worker.sweep();
    assert.deepEqual(again, { sessionsDeleted: 0, heatmapSnapshotsDeleted: 0, alertEventsDeleted: 0 });

    const keepForever = new RetentionWorker({ db, alertEventsDays: 0, intervalMs: 0 });
    assert.equal((await keepForever.sweep()).alertEventsDeleted, 0);
  } finally {
    await handle.close();
  }
});
