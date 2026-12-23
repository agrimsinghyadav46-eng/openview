import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../app.js';
import { createCacheBus } from '../cache/redisBus.js';
import { createDb, runMigrations } from '../db/client.js';
import { SESSION_COOKIE_NAME } from '../middleware/auth.js';
import {
  Counter,
  Histogram,
  MetricsRegistry,
  ordersTotal,
  recordOrderTransition,
  recordProviderHealth,
  renderMetrics,
} from './metrics.js';
import { isTracingConfigured, setTracer, startSpan, withSpan } from './tracing.js';

async function startApp() {
  const dbHandle = createDb({ memory: true });
  await runMigrations(dbHandle);
  const cacheBus = createCacheBus({ mode: 'memory', sweepIntervalMs: 0 });
  const app = createApp({
    dbHandle,
    cacheBus,
    isProduction: false,
    enableLogging: false,
    apiRateLimit: { max: 5000, windowSeconds: 60 },
    authRateLimit: { max: 500, windowSeconds: 60 },
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
      });
      await cacheBus.close();
      await dbHandle.close();
    },
  };
}

test('registry renders counters and histograms in Prometheus format', () => {
  const reg = new MetricsRegistry();
  const c = reg.register(new Counter('t_total', 'help', ['k']));
  const h = reg.register(new Histogram('t_seconds', 'help', ['k'], [0.1, 1]));
  c.inc({ k: 'a' });
  c.inc({ k: 'a' }, 2);
  h.observe(0.05, { k: 'a' });
  h.observe(0.5, { k: 'a' });
  const out = reg.render();
  assert.match(out, /# TYPE t_total counter/);
  assert.match(out, /t_total\{k="a"\} 3/);
  assert.match(out, /t_seconds_bucket\{k="a",le="0.1"\} 1/);
  assert.match(out, /t_seconds_bucket\{k="a",le="\+Inf"\} 2/);
  assert.match(out, /t_seconds_count\{k="a"\} 2/);
});

test('label values are sanitised (no quotes/newlines injected)', () => {
  const reg = new MetricsRegistry();
  const c = reg.register(new Counter('x_total', 'h', ['k']));
  c.inc({ k: 'a"}\nevil 1' });
  assert.ok(!reg.render().includes('\nevil'));
});

test('order transitions and provider health feed the metrics', () => {
  const before = ordersTotal.get({ outcome: 'submitted' });
  recordOrderTransition(null, 'pending');
  recordOrderTransition('pending', 'rejected');
  recordOrderTransition('open', 'filled');
  assert.equal(ordersTotal.get({ outcome: 'submitted' }), before + 1);
  recordProviderHealth('binance', 'reconnecting', 'open');
  const out = renderMetrics();
  assert.match(out, /tv_feed_circuit_breaker_state\{provider="binance"\} 2/);
  assert.match(out, /tv_feed_provider_status\{provider="binance"\} 0/);
  assert.match(out, /tv_process_cpu_seconds_total /);
  assert.match(out, /tv_orders_total\{outcome="rejected"\}/);
});

test('tracing hooks are no-ops unless configured', async () => {
  assert.equal(isTracingConfigured({} as NodeJS.ProcessEnv), false);
  let started = 0;
  setTracer({
    startSpan() {
      started += 1;
      return { setAttribute() {}, recordException() {}, end() {} };
    },
  });
  startSpan('x');
  assert.equal(started, 0);
  assert.equal(await withSpan('y', async () => 7), 7);
  setTracer(null);
});

test('/metrics is protected: 401 anon, 403 bad token, 200 with token or admin session', async () => {
  const prev = process.env.METRICS_TOKEN;
  process.env.METRICS_TOKEN = 'metrics-secret-token-123';
  const app = await startApp();
  try {
    const anon = await fetch(`${app.baseUrl}/metrics`);
    assert.equal(anon.status, 401);

    const bad = await fetch(`${app.baseUrl}/metrics`, { headers: { Authorization: 'Bearer nope' } });
    assert.equal(bad.status, 403);

    const ok = await fetch(`${app.baseUrl}/metrics`, {
      headers: { Authorization: 'Bearer metrics-secret-token-123' },
    });
    assert.equal(ok.status, 200);
    const body = await ok.text();
    assert.match(body, /tv_http_request_duration_seconds_count\{method="GET",route="\/metrics",status="401"\}/);
    assert.ok(!body.includes('metrics-secret-token-123'));

    // First registered user is admin -> may scrape with the session.
    const reg = await fetch(`${app.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'adm@tvultra.test', password: 'Zebra!Quartz-4471', displayName: 'A' }),
    });
    assert.equal(reg.status, 201);
    const cookie = (reg.headers.getSetCookie?.() ?? []).find((h) => h.startsWith(`${SESSION_COOKIE_NAME}=`)) ?? '';
    const token = decodeURIComponent(cookie.split(';')[0].slice(SESSION_COOKIE_NAME.length + 1));
    const admin = await fetch(`${app.baseUrl}/metrics`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(admin.status, 200);
    assert.ok(!(await admin.text()).includes(token));

    // A non-admin user is rejected.
    const reg2 = await fetch(`${app.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'usr@tvultra.test', password: 'Zebra!Quartz-4471', displayName: 'U' }),
    });
    const cookie2 = (reg2.headers.getSetCookie?.() ?? []).find((h) => h.startsWith(`${SESSION_COOKIE_NAME}=`)) ?? '';
    const token2 = decodeURIComponent(cookie2.split(';')[0].slice(SESSION_COOKIE_NAME.length + 1));
    const user = await fetch(`${app.baseUrl}/metrics`, { headers: { Authorization: `Bearer ${token2}` } });
    assert.equal(user.status, 403);
  } finally {
    if (prev === undefined) delete process.env.METRICS_TOKEN;
    else process.env.METRICS_TOKEN = prev;
    await app.close();
  }
});
