import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../app.js';
import { createCacheBus } from '../cache/redisBus.js';
import { createDb, runMigrations } from '../db/client.js';
import { evaluateReadiness } from './readiness.js';

test('evaluateReadiness: critical db/cache failures are not ready; workers/feeds only degrade', () => {
  const ok = evaluateReadiness({ db: { ok: true }, cache: { ok: true } });
  assert.equal(ok.ready, true);
  assert.equal(ok.components.workers.critical, false);
  assert.equal(ok.components.marketFeeds.critical, false);
  assert.equal(ok.components.encryption.state, 'ok');

  const dbDown = evaluateReadiness({ db: { ok: false, error: 'secret conn string' }, cache: { ok: true } });
  assert.equal(dbDown.ready, false);
  assert.equal(dbDown.components.db.state, 'down');
  assert.ok(!JSON.stringify(dbDown).includes('secret conn string'));

  assert.equal(evaluateReadiness({ db: { ok: true }, cache: { ok: false } }).ready, false);
});

test('/readyz lists components (200) and returns 503 when the cache is down; /healthz stays simple', async () => {
  const dbHandle = createDb({ memory: true });
  await runMigrations(dbHandle);
  const cacheBus = createCacheBus({ mode: 'memory', sweepIntervalMs: 0 });
  const app = createApp({ dbHandle, cacheBus, isProduction: false, enableLogging: false });
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const res = await fetch(`${base}/readyz`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { components: Record<string, { state: string }>; db: { ok: boolean } };
    assert.deepEqual(Object.keys(body.components).sort(), ['cache', 'db', 'encryption', 'marketFeeds', 'workers']);
    assert.equal(body.components.db.state, 'ok');
    assert.equal(body.db.ok, true);

    cacheBus.healthCheck = async () => ({ ok: false, mode: 'memory' }) as never;
    const down = await fetch(`${base}/readyz`);
    assert.equal(down.status, 503);
    assert.equal(((await down.json()) as { components: Record<string, { state: string }> }).components.cache.state, 'down');

    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(Object.keys((await health.json()) as object).sort(), ['ok', 'service', 'status', 'timestamp']);
  } finally {
    await new Promise<void>((r) => {
      server.close(() => r());
      server.closeIdleConnections?.();
    });
    await cacheBus.close();
    await dbHandle.close();
  }
});
