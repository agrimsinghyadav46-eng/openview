import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { desc, eq } from 'drizzle-orm';
import { userNotificationsChannel } from '../../shared/executionTypes.js';
import {
  MARKET_TICKS_CHANNEL,
  type CanonicalTick,
  type MarketTickBusEvent,
} from '../../shared/marketDataTypes.js';
import type { StrategyRuleSpec } from '../../shared/types.js';
import { createApp } from '../app.js';
import { createCacheBus, type CacheBus } from '../cache/redisBus.js';
import { closeDb, createDb, runMigrations, type DbHandle } from '../db/client.js';
import {
  alertEvents,
  alerts,
  heatmapSnapshots,
  orders,
  tradingAccounts,
  tradingBots,
  users,
} from '../db/schema.js';
import {
  createBot,
  engageKillSwitch,
  ensureDefaultTradingAccount,
  getAccountSnapshot,
  submitOrder,
} from '../execution/executionService.js';
import { upsertOhlcvBars } from '../market/ohlcvStore.js';
import { registerUser } from '../services/authService.js';
import {
  AlertWorker,
  alertDedupLockKey,
  type FetchLike,
  type UserNotificationEvent,
} from './alertWorker.js';
import { ForwardTestWorker } from './forwardTestWorker.js';
import {
  getWorkersHealth,
  startBackgroundWorkers,
  stopBackgroundWorkers,
} from './index.js';

interface TestHarness {
  dbHandle: DbHandle;
  cacheBus: CacheBus;
  userId: string;
  cleanup: () => Promise<void>;
}

async function createTestHarness(emailPrefix = 'worker'): Promise<TestHarness> {
  const dbHandle = createDb({ memory: true });
  await runMigrations(dbHandle);
  const cacheBus = createCacheBus({ mode: 'memory', sweepIntervalMs: 0 });

  const [user] = await dbHandle.db
    .insert(users)
    .values({
      email: `${emailPrefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`,
      displayName: 'Worker Test Trader',
      passwordHash: 'test-hash-not-for-login',
      role: 'user',
    })
    .returning();

  return {
    dbHandle,
    cacheBus,
    userId: user.id,
    cleanup: async () => {
      await cacheBus.close();
      await closeDb(dbHandle);
    },
  };
}

function makeTick(symbol: string, price: number, overrides?: Partial<CanonicalTick>): CanonicalTick {
  const now = Date.now();
  return {
    symbol,
    price,
    bid: price - 0.05,
    ask: price + 0.05,
    timestamp: now,
    receivedAt: now,
    provider: 'binance',
    feedStatus: 'live',
    ...overrides,
  };
}

function makeAlwaysLongSpec(symbol: string): StrategyRuleSpec {
  return {
    id: `spec-${symbol.toLowerCase()}-breakout`,
    name: `${symbol} Breakout Entry`,
    summary: 'Deterministic breakout rule for forward-test worker verification',
    symbol,
    timeframe: '15m',
    direction: 'long',
    entryLong: {
      combinator: 'AND',
      conditions: [
        {
          id: 'close-gt-open',
          label: 'Close > Open',
          left: { kind: 'price', field: 'close' },
          operator: '>',
          right: { kind: 'price', field: 'open' },
        },
      ],
    },
    exitLong: {
      combinator: 'AND',
      conditions: [],
    },
    execution: {
      initialCapital: 100_000,
      commissionPct: 0.05,
      slippageBps: 2,
      orderSizeType: 'percent_of_equity',
      orderSizeValue: 10,
      processOnClose: true,
      allowShort: false,
    },
    risk: {
      stopLossPct: 2,
      takeProfitPct: 4,
      riskPerTradePct: 1,
      maxDailyLossPct: 5,
      maxPositionPct: 20,
      pyramiding: 1,
    },
    strictRulesNote: 'Zero-lookahead deterministic breakout test rule.',
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

test('AlertWorker fires price_above, price_below, and volatility_cluster alerts 24/7 with zero browser tabs & delivers over user:notifications:<userId>', async () => {
  const harness = await createTestHarness('alerts');
  const { dbHandle, cacheBus, userId } = harness;
  const receivedNotifications: UserNotificationEvent[] = [];

  const unsub = await cacheBus.subscribe(userNotificationsChannel(userId), (raw) => {
    receivedNotifications.push(JSON.parse(raw) as UserNotificationEvent);
  });

  const worker = new AlertWorker({
    db: dbHandle.db,
    cacheBus,
    sweepIntervalMs: 0,
  });
  await worker.start();

  try {
    const [aboveAlert] = await dbHandle.db
      .insert(alerts)
      .values({
        userId,
        symbol: 'BTCUSDT',
        kind: 'price_above',
        condition: { targetPrice: 70_000, note: 'Breakout level' },
        channels: ['in_app'],
        cooldownSeconds: 60,
        active: true,
      })
      .returning();

    const [belowAlert] = await dbHandle.db
      .insert(alerts)
      .values({
        userId,
        symbol: 'ETHUSDT',
        kind: 'price_below',
        condition: { targetPrice: 2_500, note: 'Support lost' },
        channels: ['in_app'],
        cooldownSeconds: 60,
        active: true,
      })
      .returning();

    const [volAlert] = await dbHandle.db
      .insert(alerts)
      .values({
        userId,
        symbol: 'NVDA',
        kind: 'volatility_cluster',
        condition: { threshold: 1.85 },
        channels: ['in_app', 'email'],
        cooldownSeconds: 60,
        active: true,
      })
      .returning();

    // Publish real-time ticks on CacheBus (zero browser tabs connected!)
    const tickAbove: MarketTickBusEvent = {
      type: 'tick',
      tick: makeTick('BTCUSDT', 70_250),
      publishedAt: Date.now(),
    };
    const tickBelow: MarketTickBusEvent = {
      type: 'tick',
      tick: makeTick('ETHUSDT', 2_480),
      publishedAt: Date.now(),
    };

    await cacheBus.publishJson(MARKET_TICKS_CHANNEL, tickAbove);
    await cacheBus.publishJson(MARKET_TICKS_CHANNEL, tickBelow);

    await waitFor(() => receivedNotifications.length >= 2);

    // Seed a real heatmap snapshot with NVDA entering EXTREME volatility cluster (2.25x)
    await dbHandle.db.insert(heatmapSnapshots).values({
      capturedAt: new Date(),
      payload: {
        assetClass: 'all',
        instruments: [
          {
            symbol: 'NVDA',
            price: 142.5,
            hasLivePrice: true,
            feedStatus: 'live',
            volatilityRatio: 2.25,
            volatilityCluster: 'extreme',
            realizedVolPct: 5.4,
            baselineVolPct: 2.4,
            changePercent: 4.8,
          },
        ],
      },
      feedHealth: {},
    });

    const volResults = await worker.runVolatilitySweep();
    assert.equal(volResults.length, 1);
    assert.equal(volResults[0].alertId, volAlert.id);
    assert.equal(volResults[0].deliveryStatus, 'partial:queued_no_smtp');

    await waitFor(() => receivedNotifications.length >= 3);

    const dbEvents = await dbHandle.db
      .select()
      .from(alertEvents)
      .where(eq(alertEvents.userId, userId))
      .orderBy(desc(alertEvents.createdAt));
    assert.equal(dbEvents.length, 3);

    const [updatedAbove] = await dbHandle.db
      .select()
      .from(alerts)
      .where(eq(alerts.id, aboveAlert.id));
    assert.equal(updatedAbove.triggerCount, 1);
    assert.ok(updatedAbove.lastTriggeredAt instanceof Date);

    const [updatedBelow] = await dbHandle.db
      .select()
      .from(alerts)
      .where(eq(alerts.id, belowAlert.id));
    assert.equal(updatedBelow.triggerCount, 1);

    const [updatedVol] = await dbHandle.db
      .select()
      .from(alerts)
      .where(eq(alerts.id, volAlert.id));
    assert.equal(updatedVol.triggerCount, 1);

    assert.equal(
      receivedNotifications.every((n) => n.type === 'alert_triggered' && n.userId === userId),
      true,
    );
  } finally {
    await unsub();
    await worker.stop();
    await harness.cleanup();
  }
});

test('AlertWorker enforces cooldown & CacheBus alert:lock:<id> dedup so multi-instance replicas never double-fire', async () => {
  const harness = await createTestHarness('dedup');
  const { dbHandle, cacheBus, userId } = harness;

  let currentNow = Date.now();
  const workerA = new AlertWorker({
    db: dbHandle.db,
    cacheBus,
    sweepIntervalMs: 0,
    dedupLockSeconds: 10,
    nowFn: () => currentNow,
  });
  const workerB = new AlertWorker({
    db: dbHandle.db,
    cacheBus,
    sweepIntervalMs: 0,
    dedupLockSeconds: 10,
    nowFn: () => currentNow,
  });

  try {
    const [alertRow] = await dbHandle.db
      .insert(alerts)
      .values({
        userId,
        symbol: 'BTCUSDT',
        kind: 'price_above',
        condition: { targetPrice: 60_000 },
        channels: ['in_app'],
        cooldownSeconds: 120,
        active: true,
      })
      .returning();

    const tick = makeTick('BTCUSDT', 61_000);

    // Simulate two concurrent replica workers evaluating the exact same tick simultaneously
    const [resA, resB] = await Promise.all([
      workerA.handleTick(tick),
      workerB.handleTick(tick),
    ]);

    assert.equal(resA.length + resB.length, 1, 'Only one replica should fire');
    assert.ok(
      (await cacheBus.get(alertDedupLockKey(alertRow.id))) !== null,
      'Dedup lock key alert:lock:<id> must be present in CacheBus',
    );

    // Clear lock manually while still inside 120s cooldown -> DB cooldown still prevents re-fire!
    await cacheBus.del(alertDedupLockKey(alertRow.id));
    currentNow += 30_000; // only 30s elapsed (< 120s cooldown)
    const duringCooldown = await workerA.handleTick(tick);
    assert.equal(duringCooldown.length, 0);

    // Advance past 120s cooldown -> alert is allowed to fire a second time
    currentNow += 120_000;
    const afterCooldown = await workerA.handleTick(tick);
    assert.equal(afterCooldown.length, 1);

    const rows = await dbHandle.db
      .select()
      .from(alertEvents)
      .where(eq(alertEvents.alertId, alertRow.id));
    assert.equal(rows.length, 2);
  } finally {
    await harness.cleanup();
  }
});

test('AlertWorker blocks SSRF webhooks at delivery time and delivers valid HTTPS webhooks with X-TV-Ultra-Event header', async () => {
  const harness = await createTestHarness('webhook');
  const { dbHandle, cacheBus, userId } = harness;

  const fetchCalls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  const mockFetch: FetchLike = async (input, init) => {
    const headers: Record<string, string> = {};
    if (init?.headers && typeof init.headers === 'object' && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        headers[k] = v;
      }
    }
    fetchCalls.push({
      url: String(input),
      headers,
      body: typeof init?.body === 'string' ? init.body : '',
    });
    return { ok: true, status: 200 };
  };

  const worker = new AlertWorker({
    db: dbHandle.db,
    cacheBus,
    sweepIntervalMs: 0,
    fetchFn: mockFetch,
    ssrfOptions: {
      lookup: async (hostname) => {
        if (hostname === 'rebind-private.example.com') {
          return [{ address: '169.254.169.254', family: 4 }];
        }
        return [{ address: '93.184.216.34', family: 4 }];
      },
    },
  });

  try {
    // 1. Alert pointing to a private/metadata DNS rebinding target -> MUST be blocked before fetch
    const [ssrfAlert] = await dbHandle.db
      .insert(alerts)
      .values({
        userId,
        symbol: 'AAPL',
        kind: 'price_above',
        condition: { targetPrice: 200 },
        channels: [{ type: 'webhook', url: 'https://rebind-private.example.com/hook' }],
        cooldownSeconds: 60,
        active: true,
      })
      .returning();

    // 2. Alert pointing to a valid public HTTPS webhook
    const [validAlert] = await dbHandle.db
      .insert(alerts)
      .values({
        userId,
        symbol: 'AAPL',
        kind: 'price_above',
        condition: { targetPrice: 200 },
        channels: [{ type: 'webhook', url: 'https://hooks.example.com/alerts' }],
        cooldownSeconds: 60,
        active: true,
      })
      .returning();

    const results = await worker.handleTick(makeTick('AAPL', 210));
    assert.equal(results.length, 2);

    // Fetch MUST only have been invoked once (for the valid public HTTPS webhook)
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, 'https://hooks.example.com/alerts');
    assert.equal(fetchCalls[0].headers['X-TV-Ultra-Event'], 'alert.triggered');

    const parsedBody = JSON.parse(fetchCalls[0].body) as Record<string, unknown>;
    assert.equal(parsedBody.symbol, 'AAPL');
    assert.equal(parsedBody.alertId, validAlert.id);

    const [ssrfEvent] = await dbHandle.db
      .select()
      .from(alertEvents)
      .where(eq(alertEvents.alertId, ssrfAlert.id));
    assert.equal(ssrfEvent.deliveryStatus, 'blocked_ssrf');

    const [validEvent] = await dbHandle.db
      .select()
      .from(alertEvents)
      .where(eq(alertEvents.alertId, validAlert.id));
    assert.equal(validEvent.deliveryStatus, 'delivered');
  } finally {
    await harness.cleanup();
  }
});

test('ForwardTestWorker triggers open limit & bracket SL/TP orders on tick 24/7 and respects Kill Switch for running bots', async () => {
  const harness = await createTestHarness('forward');
  const { dbHandle, cacheBus, userId } = harness;

  const account = await ensureDefaultTradingAccount(userId, dbHandle.db);
  const worker = new ForwardTestWorker({
    db: dbHandle.db,
    cacheBus,
    botSweepIntervalMs: 0,
  });
  await worker.start();

  try {
    // 1. Place a limit buy order with bracket Stop Loss & Take Profit
    const limitOrderRes = await submitOrder(
      userId,
      {
        accountId: account.id,
        idempotencyKey: 'worker-limit-entry-1',
        symbol: 'BTCUSDT',
        side: 'buy',
        orderType: 'limit',
        qty: 0.1,
        limitPrice: 50_000,
        stopLoss: 48_000,
        takeProfit: 55_000,
        referencePrice: 52_000,
      },
      { db: dbHandle.db, cacheBus, actor: 'user' },
    );
    assert.equal(limitOrderRes.order.status, 'open');

    // 2. Publish market tick crossing limit price -> worker triggers entry + spawns bracket SL/TP legs!
    await cacheBus.publishJson(MARKET_TICKS_CHANNEL, {
      type: 'tick',
      tick: makeTick('BTCUSDT', 49_900),
      publishedAt: Date.now(),
    });

    await waitFor(() => worker.getHealth().pendingOrdersTriggered >= 1);

    const afterEntry = await getAccountSnapshot(userId, account.id, {
      db: dbHandle.db,
      cacheBus,
    });
    assert.equal(afterEntry.positions.length, 1);
    assert.equal(afterEntry.positions[0].symbol, 'BTCUSDT');
    const openBrackets = afterEntry.orders.filter((o) => o.status === 'open');
    assert.equal(openBrackets.length, 2, 'Bracket SL + TP child orders should be open');

    // 3. Publish market tick hitting Take Profit (55_500) -> closes position & cancels OCO SL leg!
    await cacheBus.publishJson(MARKET_TICKS_CHANNEL, {
      type: 'tick',
      tick: makeTick('BTCUSDT', 55_500),
      publishedAt: Date.now(),
    });

    await waitFor(() => worker.getHealth().pendingOrdersTriggered >= 2);

    const afterTp = await getAccountSnapshot(userId, account.id, {
      db: dbHandle.db,
      cacheBus,
    });
    assert.equal(afterTp.positions.length, 0, 'TP bracket should close position');
    assert.equal(
      afterTp.orders.filter((o) => o.status === 'open').length,
      0,
      'OCO sibling SL leg should be cancelled',
    );

    // 4. Create a running trading bot backed by persisted OHLCV bars (zero fake prices)
    const nowSec = Math.floor(Date.now() / 1000) - 60 * 15 * 10;
    const bars = Array.from({ length: 8 }, (_, idx) => ({
      time: nowSec + idx * 900,
      open: 100 + idx,
      high: 103 + idx,
      low: 99 + idx,
      close: 102 + idx, // close > open triggers entryLong
      volume: 1_000,
    }));
    await upsertOhlcvBars('SOLUSDT', '15m', bars, 'binance', dbHandle.db);

    const bot = await createBot(
      userId,
      {
        accountId: account.id,
        name: 'SOL 24/7 Runner',
        symbol: 'SOLUSDT',
        timeframe: '15m',
        status: 'running',
        config: {
          notionalUsd: 2_000,
          spec: makeAlwaysLongSpec('SOLUSDT'),
        },
      },
      { db: dbHandle.db },
    );

    const sweep1 = await worker.runBotSweep();
    assert.equal(sweep1.length, 1);
    assert.equal(sweep1[0].status, 'order_submitted');
    assert.equal(sweep1[0].botId, bot.id);

    // Running sweep again on the same bar does not double-order
    const sweep2 = await worker.runBotSweep();
    assert.equal(sweep2[0].status, 'skipped_already_evaluated');

    // 5. Engage Kill Switch -> even if a bot row is running, worker MUST skip it and submit 0 orders!
    await engageKillSwitch(userId, account.id, 'Unit test emergency halt', {
      db: dbHandle.db,
      cacheBus,
      flattenPositions: false,
    });

    // Manually insert another bot with status='running' on the kill-switched account to prove worker-side enforcement
    const [runningUnderKill] = await dbHandle.db
      .insert(tradingAccounts)
      .values({
        userId,
        name: 'Killed Account',
        mode: 'paper',
        brokerId: 'paper',
        killSwitchEngaged: true,
        killSwitchReason: 'Risk desk halt',
      })
      .returning();

    await dbHandle.db.insert(tradingBots).values({
      userId,
      accountId: runningUnderKill.id,
      name: 'Blocked By Kill Switch',
      symbol: 'SOLUSDT',
      timeframe: '15m',
      status: 'running',
      config: {
        notionalUsd: 1_000,
        spec: makeAlwaysLongSpec('SOLUSDT'),
      },
    });

    const ordersBeforeKillSweep = await dbHandle.db
      .select()
      .from(orders)
      .where(eq(orders.accountId, runningUnderKill.id));
    assert.equal(ordersBeforeKillSweep.length, 0);

    const sweepWhileKilled = await worker.runBotSweep();
    assert.ok(
      sweepWhileKilled.some((o) => o.status === 'skipped_kill_switch'),
      'Worker must skip bots when account killSwitchEngaged === true',
    );

    const ordersAfterKillSweep = await dbHandle.db
      .select()
      .from(orders)
      .where(eq(orders.accountId, runningUnderKill.id));
    assert.equal(ordersAfterKillSweep.length, 0);
  } finally {
    await worker.stop();
    await harness.cleanup();
  }
});

test('startBackgroundWorkers / stopBackgroundWorkers lifecycle and /api/notifications/stream + /recent routes', async () => {
  const dbHandle = createDb({ memory: true });
  await runMigrations(dbHandle);
  const cacheBus = createCacheBus({ mode: 'memory', sweepIntervalMs: 0 });

  const reg = await registerUser(
    {
      email: `notif-${Date.now()}@example.com`,
      password: 'StrongPassword!123',
      displayName: 'SSE Tester',
    },
    dbHandle.db,
  );
  const userId = reg.user.id;
  const cookieHeader = `tv_ultra_session=${reg.sessionToken}`;

  const app = createApp({
    dbHandle,
    cacheBus,
    enableLogging: false,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  await startBackgroundWorkers({
    db: dbHandle.db,
    cacheBus,
    alertWorker: { sweepIntervalMs: 0 },
    forwardTestWorker: { botSweepIntervalMs: 0 },
  });

  try {
    const health = getWorkersHealth();
    assert.equal(health.running, true);
    assert.equal(health.alertWorker.running, true);
    assert.equal(health.forwardTestWorker.running, true);

    // Create a persistent price alert for this user
    await dbHandle.db.insert(alerts).values({
      userId,
      symbol: 'BTCUSDT',
      kind: 'price_above',
      condition: { targetPrice: 65_000 },
      channels: ['in_app'],
      cooldownSeconds: 60,
      active: true,
    });

    // Open authenticated SSE stream to /api/notifications/stream
    const sseReceived: string[] = [];
    const sseReq = http.get(
      `${baseUrl}/api/notifications/stream`,
      { headers: { Cookie: cookieHeader } },
      (res) => {
        assert.equal(res.statusCode, 200);
        res.on('data', (chunk: Buffer) => {
          sseReceived.push(chunk.toString('utf8'));
        });
      },
    );

    await waitFor(() => sseReceived.join('').includes('event: connected'));

    // Publish market tick -> AlertWorker fires alert -> SSE stream receives live notification!
    await cacheBus.publishJson(MARKET_TICKS_CHANNEL, {
      type: 'tick',
      tick: makeTick('BTCUSDT', 66_000),
      publishedAt: Date.now(),
    });

    await waitFor(() => sseReceived.join('').includes('event: notification'));
    const fullStream = sseReceived.join('');
    assert.ok(fullStream.includes('alert_triggered'));
    assert.ok(fullStream.includes('BTCUSDT'));

    sseReq.destroy();

    // Verify GET /api/notifications/recent returns persisted alertEvents
    const recentRes = await fetch(`${baseUrl}/api/notifications/recent`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(recentRes.status, 200);
    const recentBody = (await recentRes.json()) as {
      ok: boolean;
      alertEvents: Array<{ symbol: string }>;
      items: Array<{ type: string }>;
    };
    assert.equal(recentBody.ok, true);
    assert.equal(recentBody.alertEvents.length, 1);
    assert.equal(recentBody.alertEvents[0].symbol, 'BTCUSDT');
    assert.ok(recentBody.items.some((i) => i.type === 'alert_triggered'));
  } finally {
    await stopBackgroundWorkers();
    assert.equal(getWorkersHealth().running, false);
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeIdleConnections?.();
    });
    await cacheBus.close();
    await closeDb(dbHandle);
  }
});
