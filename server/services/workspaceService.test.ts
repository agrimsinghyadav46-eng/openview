import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import cookieParser from 'cookie-parser';
import express from 'express';
import { DEFAULT_WORKSPACE_WATCHLIST_SYMBOLS } from '../../shared/workspaceTypes.js';
import { closeDb, createDb, runMigrations, schema, type DbHandle } from '../db/client.js';
import { alertsRouter } from '../routes/alerts.js';
import { workspaceRouter } from '../routes/workspace.js';
import { hashPassword } from '../security/cryptoEnvelope.js';
import { SsrfBlockedError, type DnsLookupFn } from '../security/ssrf.js';
import { registerUser } from './authService.js';
import {
  createAlert,
  createStrategyScript,
  deleteAlert,
  deleteChartLayout,
  deleteStrategyScript,
  ensureUserWorkspaceDefaults,
  getActiveChartLayout,
  getDefaultWatchlist,
  listAlertEvents,
  listAlerts,
  listBacktestRuns,
  listChartLayouts,
  listStrategyScripts,
  normalizeWatchlistSymbols,
  recordAlertEvent,
  recordBacktestRun,
  saveActiveChartLayout,
  updateAlert,
  upsertDefaultWatchlist,
  WorkspaceNotFoundError,
} from './workspaceService.js';

async function createTestUser(handle: DbHandle, email: string, displayName: string): Promise<string> {
  const passwordHash = await hashPassword('WorkspaceTest#2026');
  const [user] = await handle.db
    .insert(schema.users)
    .values({
      email,
      displayName,
      passwordHash,
    })
    .returning();
  return user.id;
}

const publicDnsLookup: DnsLookupFn = async () => [{ address: '93.184.216.34', family: 4 }];
const privateDnsLookup: DnsLookupFn = async () => [{ address: '127.0.0.1', family: 4 }];
const internalRfc1918DnsLookup: DnsLookupFn = async () => [{ address: '10.0.12.44', family: 4 }];

// ============================================================================
// 1. Default Provisioning Idempotency & Concurrency
// ============================================================================

test('ensureUserWorkspaceDefaults provisions exact defaults and is idempotent under repeated & concurrent calls', async () => {
  const handle = createDb({ memory: true });
  try {
    await runMigrations(handle);
    const userId = await createTestUser(handle, 'defaults@tvultra.io', 'Defaults User');

    const first = await ensureUserWorkspaceDefaults(userId, handle.db);
    assert.deepEqual(first.watchlist.symbols, [...DEFAULT_WORKSPACE_WATCHLIST_SYMBOLS]);
    assert.equal(first.watchlist.isDefault, true);
    assert.equal(first.activeLayout.symbol, 'AAPL');
    assert.equal(first.activeLayout.timeframe, '1D');
    assert.equal(first.activeLayout.chartStyle, 'candles');
    assert.deepEqual(first.activeLayout.indicators, []);
    assert.deepEqual(first.activeLayout.drawings, []);
    assert.deepEqual(first.activeLayout.appearance, {});
    assert.equal(first.activeLayout.isDefault, true);

    // Sequential second call returns identical records without duplicating rows
    const second = await ensureUserWorkspaceDefaults(userId, handle.db);
    assert.equal(second.watchlist.id, first.watchlist.id);
    assert.equal(second.activeLayout.id, first.activeLayout.id);

    // Concurrent calls for a fresh user must coalesce without creating duplicate rows
    const user2Id = await createTestUser(handle, 'concurrent@tvultra.io', 'Concurrent User');
    const [c1, c2, c3] = await Promise.all([
      ensureUserWorkspaceDefaults(user2Id, handle.db),
      ensureUserWorkspaceDefaults(user2Id, handle.db),
      ensureUserWorkspaceDefaults(user2Id, handle.db),
    ]);

    assert.equal(c1.watchlist.id, c2.watchlist.id);
    assert.equal(c2.watchlist.id, c3.watchlist.id);
    assert.equal(c1.activeLayout.id, c2.activeLayout.id);
    assert.equal(c2.activeLayout.id, c3.activeLayout.id);

    const user2Layouts = await listChartLayouts(user2Id, handle.db);
    assert.equal(user2Layouts.length, 1);
  } finally {
    await closeDb(handle);
  }
});

// ============================================================================
// 2. Watchlist, Layouts/Drawings, Alerts, Strategies & Backtests Full CRUD
// ============================================================================

test('Full persistence CRUD for watchlists, chart layouts/drawings, alerts, strategies, and backtest runs', async () => {
  const handle = createDb({ memory: true });
  try {
    await runMigrations(handle);
    const userId = await createTestUser(handle, 'crud@tvultra.io', 'CRUD Trader');

    // --- Watchlist normalization (uppercase, trim, dedupe, max 100) ---
    const raw120 = [
      ' aapl ',
      'AAPL',
      'msft',
      '   ',
      'btcusdt',
      ...Array.from({ length: 115 }, (_, idx) => `sym${idx}`),
    ];
    const normalized = normalizeWatchlistSymbols(raw120);
    assert.equal(normalized.length, 100);
    assert.deepEqual(normalized.slice(0, 3), ['AAPL', 'MSFT', 'BTCUSDT']);

    const savedWatchlist = await upsertDefaultWatchlist(
      userId,
      { name: 'Desk Core', symbols: [' nvda ', 'NVDA', 'ethusdt', 'xauusd'] },
      handle.db,
    );
    assert.equal(savedWatchlist.name, 'Desk Core');
    assert.deepEqual(savedWatchlist.symbols, ['NVDA', 'ETHUSDT', 'XAUUSD']);

    const fetchedWatchlist = await getDefaultWatchlist(userId, handle.db);
    assert.ok(fetchedWatchlist);
    assert.equal(fetchedWatchlist.id, savedWatchlist.id);
    assert.deepEqual(fetchedWatchlist.symbols, ['NVDA', 'ETHUSDT', 'XAUUSD']);

    // --- Chart Layouts & Drawings ---
    const sampleDrawings = [
      {
        id: 'drw-1',
        tool: 'trendline',
        symbol: 'NVDA',
        timeframe: '15m',
        points: [
          { time: 1_764_500_000, price: 140.5 },
          { time: 1_764_600_000, price: 148.25 },
        ],
        color: '#22c58b',
        visible: true,
        locked: false,
      },
    ];
    const sampleIndicators = [
      { instanceId: 'ema-1', id: 'ema', name: 'EMA 20', pane: 'main', visible: true, params: { period: 20 } },
    ];

    const active1 = await saveActiveChartLayout(
      userId,
      {
        name: 'Momentum Setup',
        symbol: 'nvda',
        timeframe: '15m',
        chartStyle: 'hollow_candles',
        indicators: sampleIndicators,
        drawings: sampleDrawings,
        appearance: { gridVisible: false, theme: 'dark' },
      },
      handle.db,
    );
    assert.equal(active1.symbol, 'NVDA');
    assert.equal(active1.timeframe, '15m');
    assert.equal(active1.chartStyle, 'hollow_candles');
    assert.deepEqual(active1.drawings, sampleDrawings);
    assert.deepEqual(active1.indicators, sampleIndicators);
    assert.deepEqual(active1.appearance, { gridVisible: false, theme: 'dark' });

    // Partial update preserves existing appearance and indicators
    const updatedActive = await saveActiveChartLayout(
      userId,
      { timeframe: '1h' },
      handle.db,
    );
    assert.equal(updatedActive.id, active1.id);
    assert.equal(updatedActive.timeframe, '1h');
    assert.equal(updatedActive.symbol, 'NVDA');
    assert.deepEqual(updatedActive.appearance, { gridVisible: false, theme: 'dark' });
    assert.deepEqual(updatedActive.drawings, sampleDrawings);

    // Create second layout and verify promotion upon deleting active layout
    const layout2 = await saveActiveChartLayout(
      userId,
      { name: 'Macro Daily', symbol: 'SPY', timeframe: '1D', createNew: true, isDefault: true },
      handle.db,
    );
    assert.notEqual(layout2.id, active1.id);
    assert.equal(layout2.isDefault, true);

    const allLayouts = await listChartLayouts(userId, handle.db);
    assert.equal(allLayouts.length, 2);
    assert.equal(allLayouts[0].id, layout2.id);

    assert.equal(await deleteChartLayout(userId, layout2.id, handle.db), true);
    assert.equal(await deleteChartLayout(userId, layout2.id, handle.db), false);

    const promotedActive = await getActiveChartLayout(userId, handle.db);
    assert.ok(promotedActive);
    assert.equal(promotedActive.id, active1.id);
    assert.equal(promotedActive.isDefault, true);

    // --- Alerts & Alert Events ---
    const alert = await createAlert(
      userId,
      {
        symbol: 'btcusdt',
        kind: 'price_above',
        condition: { targetPrice: 105_000, note: 'Breakout resistance' },
        channels: ['in_app', { type: 'webhook', url: 'https://hooks.example.com/alerts/' }],
        cooldownSeconds: 120,
      },
      handle.db,
      { ssrf: { lookup: publicDnsLookup } },
    );
    assert.equal(alert.symbol, 'BTCUSDT');
    assert.equal(alert.kind, 'price_above');
    assert.equal(alert.active, true);
    assert.equal(alert.cooldownSeconds, 120);
    assert.deepEqual(alert.channels, [
      'in_app',
      { type: 'webhook', url: 'https://hooks.example.com/alerts' },
    ]);

    const volAlert = await createAlert(
      userId,
      {
        symbol: 'NVDA',
        kind: 'volatility_cluster',
        condition: { zScore: 2.5, window: 20 },
        channels: ['in_app'],
      },
      handle.db,
    );
    assert.equal(volAlert.kind, 'volatility_cluster');

    const patchedAlert = await updateAlert(
      userId,
      alert.id,
      { active: false, cooldownSeconds: 300, note: 'Paused before FOMC' },
      handle.db,
    );
    assert.ok(patchedAlert);
    assert.equal(patchedAlert.active, false);
    assert.equal(patchedAlert.cooldownSeconds, 300);
    assert.equal(patchedAlert.condition.note, 'Paused before FOMC');
    assert.equal(patchedAlert.condition.targetPrice, 105_000);

    const evt = await recordAlertEvent(
      userId,
      {
        alertId: alert.id,
        message: 'BTCUSDT crossed above 105000',
        payload: { price: 105_120 },
      },
      handle.db,
    );
    assert.equal(evt.alertId, alert.id);
    assert.equal(evt.symbol, 'BTCUSDT');

    const events = await listAlertEvents(userId, 10, handle.db);
    assert.equal(events.length, 1);
    assert.equal(events[0].id, evt.id);

    const alertsAfterEvent = await listAlerts(userId, handle.db);
    const reloadedAlert = alertsAfterEvent.find((a) => a.id === alert.id);
    assert.ok(reloadedAlert);
    assert.equal(reloadedAlert.triggerCount, 1);
    assert.ok(reloadedAlert.lastTriggeredAt);

    // Deleting alert cascades to alert_events
    assert.equal(await deleteAlert(userId, alert.id, handle.db), true);
    assert.equal((await listAlertEvents(userId, 10, handle.db)).length, 0);

    // --- Strategy Scripts & Backtest Runs ---
    const script = await createStrategyScript(
      userId,
      {
        name: 'EMA Cross v1',
        language: 'typescript',
        sourceCode: 'export function onBar(bar) { return bar.close > bar.open ? "buy" : null; }',
        config: { fast: 9, slow: 21 },
      },
      handle.db,
    );
    assert.equal(script.name, 'EMA Cross v1');

    const listedScripts = await listStrategyScripts(userId, handle.db);
    assert.equal(listedScripts.length, 1);
    assert.equal(listedScripts[0].id, script.id);

    const bt1 = await recordBacktestRun(
      userId,
      {
        strategyId: script.id,
        symbol: 'aapl',
        timeframe: '1h',
        params: { fast: 9, slow: 21 },
        metrics: { sharpe: 2.1, netReturnPct: 18.4 },
        trades: [{ side: 'long', pnl: 420 }],
        equityCurve: [{ time: 1_764_500_000, equity: 100_420 }],
        zeroLookaheadPassed: true,
      },
      handle.db,
    );
    assert.equal(bt1.symbol, 'AAPL');
    assert.equal(bt1.strategyId, script.id);
    assert.equal(bt1.zeroLookaheadPassed, true);

    // Deleting strategy sets backtest.strategyId = null (ON DELETE SET NULL)
    assert.equal(await deleteStrategyScript(userId, script.id, handle.db), true);
    assert.equal((await listStrategyScripts(userId, handle.db)).length, 0);

    const runsAfterDelete = await listBacktestRuns(userId, 10, handle.db);
    assert.equal(runsAfterDelete.length, 1);
    assert.equal(runsAfterDelete[0].id, bt1.id);
    assert.equal(runsAfterDelete[0].strategyId, null);
  } finally {
    await closeDb(handle);
  }
});

// ============================================================================
// 3. Strict Multi-Tenant Isolation (Service Level)
// ============================================================================

test('Strict multi-tenant isolation: User B cannot read, update, or delete User A resources', async () => {
  const handle = createDb({ memory: true });
  try {
    await runMigrations(handle);
    const userA = await createTestUser(handle, 'alice@tvultra.io', 'Alice');
    const userB = await createTestUser(handle, 'bob@tvultra.io', 'Bob');

    // Provision & customize User A resources
    await ensureUserWorkspaceDefaults(userA, handle.db);
    await upsertDefaultWatchlist(userA, { name: 'Alice Secret List', symbols: ['PLTR', 'COIN'] }, handle.db);
    const aliceLayout = await saveActiveChartLayout(
      userA,
      {
        name: 'Alice Alpha Chart',
        symbol: 'PLTR',
        timeframe: '5m',
        drawings: [{ id: 'secret-line', tool: 'hline', price: 88.5 }],
      },
      handle.db,
    );
    const aliceAlert = await createAlert(
      userA,
      {
        symbol: 'PLTR',
        kind: 'price_above',
        condition: { targetPrice: 95 },
        channels: ['in_app'],
      },
      handle.db,
    );
    await recordAlertEvent(
      userA,
      { alertId: aliceAlert.id, message: 'Alice private trigger' },
      handle.db,
    );
    const aliceStrategy = await createStrategyScript(
      userA,
      { name: 'Alice Proprietary Strat', sourceCode: 'export const alpha = 42;' },
      handle.db,
    );
    await recordBacktestRun(
      userA,
      {
        strategyId: aliceStrategy.id,
        symbol: 'PLTR',
        timeframe: '5m',
        metrics: { sharpe: 3.4 },
      },
      handle.db,
    );

    // User B reads must NEVER return User A's data
    assert.equal(await getDefaultWatchlist(userB, handle.db), null);
    assert.deepEqual(await listChartLayouts(userB, handle.db), []);
    assert.equal(await getActiveChartLayout(userB, handle.db), null);
    assert.deepEqual(await listAlerts(userB, handle.db), []);
    assert.deepEqual(await listAlertEvents(userB, 50, handle.db), []);
    assert.deepEqual(await listStrategyScripts(userB, handle.db), []);
    assert.deepEqual(await listBacktestRuns(userB, 50, handle.db), []);

    // Provision User B defaults and confirm independent state
    const bobDefaults = await ensureUserWorkspaceDefaults(userB, handle.db);
    assert.deepEqual(bobDefaults.watchlist.symbols, [...DEFAULT_WORKSPACE_WATCHLIST_SYMBOLS]);
    assert.equal(bobDefaults.activeLayout.symbol, 'AAPL');

    // User B cannot update or delete User A's layout
    await assert.rejects(
      () =>
        saveActiveChartLayout(
          userB,
          { id: aliceLayout.id, symbol: 'HACKED', drawings: [] },
          handle.db,
        ),
      (err: unknown) => err instanceof WorkspaceNotFoundError,
    );
    assert.equal(await deleteChartLayout(userB, aliceLayout.id, handle.db), false);

    // User B cannot update, trigger, or delete User A's alert
    assert.equal(
      await updateAlert(userB, aliceAlert.id, { active: false, symbol: 'HACKED' }, handle.db),
      null,
    );
    assert.equal(await deleteAlert(userB, aliceAlert.id, handle.db), false);
    await assert.rejects(
      () =>
        recordAlertEvent(
          userB,
          { alertId: aliceAlert.id, message: 'Spoofed event from Bob' },
          handle.db,
        ),
      (err: unknown) => err instanceof WorkspaceNotFoundError,
    );

    // User B cannot delete User A's strategy or link a backtest to User A's strategyId
    assert.equal(await deleteStrategyScript(userB, aliceStrategy.id, handle.db), false);
    await assert.rejects(
      () =>
        recordBacktestRun(
          userB,
          { strategyId: aliceStrategy.id, symbol: 'AAPL', timeframe: '1D' },
          handle.db,
        ),
      (err: unknown) => err instanceof WorkspaceNotFoundError,
    );

    // Verify User A's records are completely intact
    const aliceWatchlistAfter = await getDefaultWatchlist(userA, handle.db);
    assert.deepEqual(aliceWatchlistAfter?.symbols, ['PLTR', 'COIN']);

    const aliceLayoutAfter = await getActiveChartLayout(userA, handle.db);
    assert.equal(aliceLayoutAfter?.symbol, 'PLTR');
    assert.equal(aliceLayoutAfter?.drawings.length, 1);

    const aliceAlertsAfter = await listAlerts(userA, handle.db);
    assert.equal(aliceAlertsAfter.length, 1);
    assert.equal(aliceAlertsAfter[0].active, true);
    assert.equal(aliceAlertsAfter[0].symbol, 'PLTR');

    const aliceEventsAfter = await listAlertEvents(userA, 50, handle.db);
    assert.equal(aliceEventsAfter.length, 1);

    const aliceStrategiesAfter = await listStrategyScripts(userA, handle.db);
    assert.equal(aliceStrategiesAfter.length, 1);
  } finally {
    await closeDb(handle);
  }
});

// ============================================================================
// 4. SSRF Protection on Alert Webhook Channels
// ============================================================================

test('SSRF protection blocks private, loopback, metadata, non-HTTPS, and DNS-rebound webhook URLs', async () => {
  const handle = createDb({ memory: true });
  try {
    await runMigrations(handle);
    const userId = await createTestUser(handle, 'ssrf@tvultra.io', 'Security Tester');

    const blockedUrls = [
      'http://hooks.example.com/insecure',
      'https://localhost/hook',
      'https://127.0.0.1/hook',
      'https://10.0.0.5/internal',
      'https://172.16.0.10/internal',
      'https://192.168.1.1/router',
      'https://169.254.169.254/latest/meta-data/iam',
      'https://[::1]/loopback',
      'https://[fc00::1]/ula',
      'https://metadata.google.internal/computeMetadata/v1',
      'https://user:pass@93.184.216.34/creds',
    ];

    for (const badUrl of blockedUrls) {
      // Blocked in object webhook channel
      await assert.rejects(
        () =>
          createAlert(
            userId,
            {
              symbol: 'BTCUSDT',
              kind: 'price_above',
              condition: { targetPrice: 90_000 },
              channels: ['in_app', { type: 'webhook', url: badUrl }],
            },
            handle.db,
          ),
        (err: unknown) => err instanceof SsrfBlockedError,
        `Expected SsrfBlockedError for object channel URL: ${badUrl}`,
      );

      // Blocked in raw string channel
      await assert.rejects(
        () =>
          createAlert(
            userId,
            {
              symbol: 'BTCUSDT',
              kind: 'price_above',
              condition: { targetPrice: 90_000 },
              channels: [badUrl],
            },
            handle.db,
          ),
        (err: unknown) => err instanceof SsrfBlockedError,
        `Expected SsrfBlockedError for string channel URL: ${badUrl}`,
      );
    }

    // Blocked in webhook: prefix string, missing url on webhook object, and top-level webhookUrl
    await assert.rejects(
      () =>
        createAlert(
          userId,
          {
            symbol: 'AAPL',
            kind: 'price_below',
            channels: ['webhook:https://127.0.0.1:8443/cb'],
          },
          handle.db,
        ),
      (err: unknown) => err instanceof SsrfBlockedError,
    );

    await assert.rejects(
      () =>
        createAlert(
          userId,
          {
            symbol: 'AAPL',
            kind: 'price_below',
            channels: [{ type: 'webhook' }],
          },
          handle.db,
        ),
      (err: unknown) => err instanceof SsrfBlockedError,
    );

    await assert.rejects(
      () =>
        createAlert(
          userId,
          {
            symbol: 'AAPL',
            kind: 'price_below',
            webhookUrl: 'http://127.0.0.1:4000/hook',
          },
          handle.db,
        ),
      (err: unknown) => err instanceof SsrfBlockedError,
    );

    // Blocked when public-looking domain resolves to loopback or RFC 1918 IP via DNS
    await assert.rejects(
      () =>
        createAlert(
          userId,
          {
            symbol: 'ETHUSDT',
            kind: 'price_above',
            channels: [{ type: 'webhook', url: 'https://rebind.evil.test/hook' }],
          },
          handle.db,
          { ssrf: { lookup: privateDnsLookup } },
        ),
      (err: unknown) => err instanceof SsrfBlockedError && err.code === 'DNS_PRIVATE_IP',
    );

    await assert.rejects(
      () =>
        createAlert(
          userId,
          {
            symbol: 'ETHUSDT',
            kind: 'price_above',
            channels: [{ type: 'webhook', url: 'https://internal-alias.example.com/hook' }],
          },
          handle.db,
          { ssrf: { lookup: internalRfc1918DnsLookup } },
        ),
      (err: unknown) => err instanceof SsrfBlockedError && err.code === 'DNS_PRIVATE_IP',
    );

    // Valid alert created with literal public IP HTTPS webhook succeeds
    const validAlert = await createAlert(
      userId,
      {
        symbol: 'AAPL',
        kind: 'price_above',
        condition: { targetPrice: 250 },
        channels: ['in_app', { type: 'webhook', url: 'https://93.184.216.34/alerts/' }],
      },
      handle.db,
    );
    assert.deepEqual(validAlert.channels, [
      'in_app',
      { type: 'webhook', url: 'https://93.184.216.34/alerts' },
    ]);

    // SSRF also blocked on PATCH / updateAlert!
    await assert.rejects(
      () =>
        updateAlert(
          userId,
          validAlert.id,
          { channels: [{ type: 'webhook', url: 'https://169.254.169.254/latest/meta-data' }] },
          handle.db,
        ),
      (err: unknown) => err instanceof SsrfBlockedError,
    );

    // Confirm no invalid alerts leaked into DB
    const allAlerts = await listAlerts(userId, handle.db);
    assert.equal(allAlerts.length, 1);
    assert.equal(allAlerts[0].id, validAlert.id);
  } finally {
    await closeDb(handle);
  }
});

// ============================================================================
// 5. HTTP Express Router Integration Tests (Auth, Zod, Multi-Tenant, SSRF)
// ============================================================================

test('Express workspaceRouter and alertsRouter enforce requireAuth, Zod validation, SSRF, and multi-tenant isolation', async () => {
  const handle = createDb({ memory: true });
  await runMigrations(handle);

  const app = express();
  app.locals.db = handle.db;
  app.locals.ssrfOptions = { lookup: publicDnsLookup };
  app.use(cookieParser());
  app.use(express.json());
  app.use('/api/workspace', workspaceRouter);
  app.use('/api/alerts', alertsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  async function reqJson<T = Record<string, unknown>>(
    method: string,
    path: string,
    opts?: { token?: string; body?: unknown },
  ): Promise<{ status: number; data: T }> {
    const headers: Record<string, string> = {};
    if (opts?.token) headers.Authorization = `Bearer ${opts.token}`;
    if (opts?.body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const data = (await res.json()) as T;
    return { status: res.status, data };
  }

  try {
    // 1. Unauthenticated access rejected with 401
    const unauthBoot = await reqJson('GET', '/api/workspace/bootstrap');
    assert.equal(unauthBoot.status, 401);
    assert.equal(unauthBoot.data.error, 'UNAUTHORIZED');

    const unauthAlerts = await reqJson('GET', '/api/alerts');
    assert.equal(unauthAlerts.status, 401);

    // 2. Register two independent users with real session tokens
    const sessionA = await registerUser(
      { email: 'http-alice@tvultra.io', password: 'StrongPassword#1', displayName: 'HTTP Alice' },
      handle.db,
    );
    const sessionB = await registerUser(
      { email: 'http-bob@tvultra.io', password: 'StrongPassword#2', displayName: 'HTTP Bob' },
      handle.db,
    );

    // 3. Bootstrap returns defaults for Alice
    const bootA = await reqJson<{
      ok: boolean;
      watchlist: { symbols: string[] };
      layouts: Array<{ id: string }>;
      activeLayout: { id: string; symbol: string; timeframe: string };
      alerts: unknown[];
      recentAlertEvents: unknown[];
    }>('GET', '/api/workspace/bootstrap', { token: sessionA.sessionToken });
    assert.equal(bootA.status, 200);
    assert.equal(bootA.data.ok, true);
    assert.deepEqual(bootA.data.watchlist.symbols, [...DEFAULT_WORKSPACE_WATCHLIST_SYMBOLS]);
    assert.equal(bootA.data.activeLayout.symbol, 'AAPL');
    assert.equal(bootA.data.layouts.length, 1);

    // 4. PUT /api/workspace/watchlist normalizes symbols & validates Zod constraints
    const putWl = await reqJson<{ ok: boolean; watchlist: { symbols: string[] } }>(
      'PUT',
      '/api/workspace/watchlist',
      { token: sessionA.sessionToken, body: { name: 'Alpha', symbols: [' tsla ', 'TSLA', 'nvda'] } },
    );
    assert.equal(putWl.status, 200);
    assert.deepEqual(putWl.data.watchlist.symbols, ['TSLA', 'NVDA']);

    const badWl = await reqJson('PUT', '/api/workspace/watchlist', {
      token: sessionA.sessionToken,
      body: { symbols: Array.from({ length: 101 }, (_, i) => `S${i}`) },
    });
    assert.equal(badWl.status, 400);

    // 5. Layouts CRUD + drawings persistence
    const putLayout = await reqJson<{ ok: boolean; layout: { id: string; symbol: string; drawings: unknown[] } }>(
      'PUT',
      '/api/workspace/layouts/active',
      {
        token: sessionA.sessionToken,
        body: {
          symbol: 'btcusdt',
          timeframe: '4h',
          drawings: [{ id: 'd1', tool: 'hline', price: 98_500 }],
        },
      },
    );
    assert.equal(putLayout.status, 200);
    assert.equal(putLayout.data.layout.symbol, 'BTCUSDT');
    assert.equal(putLayout.data.layout.drawings.length, 1);
    const aliceLayoutId = putLayout.data.layout.id;

    // Bob cannot modify or delete Alice's layout -> 404
    const bobStealLayout = await reqJson('PUT', '/api/workspace/layouts/active', {
      token: sessionB.sessionToken,
      body: { id: aliceLayoutId, symbol: 'SPY' },
    });
    assert.equal(bobStealLayout.status, 404);

    const bobDeleteLayout = await reqJson('DELETE', `/api/workspace/layouts/${aliceLayoutId}`, {
      token: sessionB.sessionToken,
    });
    assert.equal(bobDeleteLayout.status, 404);

    // 6. Strategies & Backtests endpoints
    const createStrat = await reqJson<{ ok: boolean; strategy: { id: string; name: string } }>(
      'POST',
      '/api/workspace/strategies',
      {
        token: sessionA.sessionToken,
        body: { name: 'Mean Reversion', sourceCode: 'export function run() { return 1; }' },
      },
    );
    assert.equal(createStrat.status, 201);
    const aliceStratId = createStrat.data.strategy.id;

    await recordBacktestRun(
      sessionA.user.id,
      { strategyId: aliceStratId, symbol: 'BTCUSDT', timeframe: '4h', metrics: { sharpe: 1.75 } },
      handle.db,
    );

    const aliceBacktests = await reqJson<{ ok: boolean; backtests: Array<{ id: string }> }>(
      'GET',
      '/api/workspace/backtests?limit=10',
      { token: sessionA.sessionToken },
    );
    assert.equal(aliceBacktests.status, 200);
    assert.equal(aliceBacktests.data.backtests.length, 1);

    const bobBacktests = await reqJson<{ ok: boolean; backtests: unknown[] }>(
      'GET',
      '/api/workspace/backtests',
      { token: sessionB.sessionToken },
    );
    assert.equal(bobBacktests.status, 200);
    assert.equal(bobBacktests.data.backtests.length, 0);

    const bobDeleteStrat = await reqJson('DELETE', `/api/workspace/strategies/${aliceStratId}`, {
      token: sessionB.sessionToken,
    });
    assert.equal(bobDeleteStrat.status, 404);

    // 7. Alerts CRUD + SSRF blocking + multi-tenant 404
    const ssrfBlocked = await reqJson('POST', '/api/alerts', {
      token: sessionA.sessionToken,
      body: {
        symbol: 'BTCUSDT',
        kind: 'price_above',
        condition: { targetPrice: 110_000 },
        channels: ['in_app', { type: 'webhook', url: 'http://127.0.0.1:9000/hook' }],
      },
    });
    assert.equal(ssrfBlocked.status, 400);
    assert.equal(ssrfBlocked.data.ok, false);
    assert.equal(ssrfBlocked.data.code, 'NON_HTTPS');

    const createValidAlert = await reqJson<{ ok: boolean; alert: { id: string; symbol: string } }>(
      'POST',
      '/api/alerts',
      {
        token: sessionA.sessionToken,
        body: {
          symbol: 'BTCUSDT',
          kind: 'price_above',
          condition: { targetPrice: 110_000 },
          channels: ['in_app', { type: 'webhook', url: 'https://hooks.example.com/tv-ultra' }],
        },
      },
    );
    assert.equal(createValidAlert.status, 201);
    const aliceAlertId = createValidAlert.data.alert.id;

    // Bob cannot patch or delete Alice's alert -> 404
    const bobPatchAlert = await reqJson('PATCH', `/api/alerts/${aliceAlertId}`, {
      token: sessionB.sessionToken,
      body: { active: false },
    });
    assert.equal(bobPatchAlert.status, 404);

    const bobDeleteAlert = await reqJson('DELETE', `/api/alerts/${aliceAlertId}`, {
      token: sessionB.sessionToken,
    });
    assert.equal(bobDeleteAlert.status, 404);

    const bobGetAlerts = await reqJson<{ ok: boolean; alerts: unknown[]; events: unknown[] }>(
      'GET',
      '/api/alerts',
      { token: sessionB.sessionToken },
    );
    assert.equal(bobGetAlerts.status, 200);
    assert.equal(bobGetAlerts.data.alerts.length, 0);

    // Alice patches and deletes her own alert cleanly
    const alicePatchAlert = await reqJson<{ ok: boolean; alert: { active: boolean } }>(
      'PATCH',
      `/api/alerts/${aliceAlertId}`,
      { token: sessionA.sessionToken, body: { active: false } },
    );
    assert.equal(alicePatchAlert.status, 200);
    assert.equal(alicePatchAlert.data.alert.active, false);

    const aliceEvents = await reqJson<{ ok: boolean; events: unknown[] }>(
      'GET',
      '/api/alerts/events?limit=20',
      { token: sessionA.sessionToken },
    );
    assert.equal(aliceEvents.status, 200);
    assert.deepEqual(aliceEvents.data.events, []);

    const aliceDeleteAlert = await reqJson('DELETE', `/api/alerts/${aliceAlertId}`, {
      token: sessionA.sessionToken,
    });
    assert.equal(aliceDeleteAlert.status, 200);

    const aliceDeleteStrat = await reqJson('DELETE', `/api/workspace/strategies/${aliceStratId}`, {
      token: sessionA.sessionToken,
    });
    assert.equal(aliceDeleteStrat.status, 200);

    const aliceDeleteLayout = await reqJson('DELETE', `/api/workspace/layouts/${aliceLayoutId}`, {
      token: sessionA.sessionToken,
    });
    assert.equal(aliceDeleteLayout.status, 200);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeDb(handle);
  }
});
