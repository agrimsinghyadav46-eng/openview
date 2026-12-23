import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import cookieParser from 'cookie-parser';
import express from 'express';
import { eq } from 'drizzle-orm';
import {
  userNotificationsChannel,
  type ExecutionAccountSnapshot,
  type ExecutionNotificationEvent,
  type LedgerEntryDto,
} from '../../shared/executionTypes.js';
import type { PaperAccountState } from '../../shared/types.js';
import { createCacheBus, type CacheBus } from '../cache/redisBus.js';
import { createDb, runMigrations, type DbHandle } from '../db/client.js';
import { ledgerEntries, tradingAccounts } from '../db/schema.js';
import { SESSION_COOKIE_NAME } from '../middleware/auth.js';
import { executionRouter } from '../routes/execution.js';
import { strategyRouter } from '../routes/strategy.js';
import { SsrfBlockedError } from '../security/ssrf.js';
import { registerUser } from '../services/authService.js';
import { upsertUserSecret } from '../services/secretsStore.js';
import {
  AlpacaBrokerAdapter,
  BinanceBrokerAdapter,
  ExecutionError,
  IbkrBrokerAdapter,
  signBinanceQuery,
  type FetchLike,
} from './brokerAdapters.js';
import {
  cancelOrder,
  createBot,
  engageKillSwitch,
  ensureDefaultTradingAccount,
  getAccountSnapshot,
  listBots,
  resetKillSwitch,
  submitOrder,
  switchBrokerMode,
  toUnits,
  triggerPendingOrdersOnTick,
  updateBotStatus,
  updateRiskLimits,
} from './executionService.js';
import { calculateExecutionPricing, evaluatePreTradeRisk } from './riskEngine.js';

// ============================================================================
// Test harness helpers
// ============================================================================

interface TestEnv {
  dbHandle: DbHandle;
  cacheBus: CacheBus;
  server: http.Server;
  baseUrl: string;
  close(): Promise<void>;
}

async function createTestEnv(): Promise<TestEnv> {
  const dbHandle = createDb({ memory: true });
  await runMigrations(dbHandle);
  const cacheBus = createCacheBus({ mode: 'memory' });

  const app = express();
  app.locals.dbHandle = dbHandle;
  app.locals.db = dbHandle.db;
  app.locals.cacheBus = cacheBus;
  app.locals.dnsLookup = async () => [{ address: '93.184.216.34', family: 4 }];
  app.use(cookieParser());
  app.use(express.json());
  app.use('/api/execution', executionRouter);
  app.use('/api', strategyRouter);
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const message = err instanceof Error ? err.message : String(err);
    if (!res.headersSent) {
      res.status(500).json({ ok: false, error: 'INTERNAL_ERROR', message });
    }
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;

  return {
    dbHandle,
    cacheBus,
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await cacheBus.close();
      await dbHandle.close();
    },
  };
}

async function createTestUser(db: DbHandle['db'], email: string, displayName: string) {
  return registerUser(
    { email, password: 'StrongPassword!123', displayName },
    db,
  );
}

async function apiJson<T = Record<string, unknown>>(
  baseUrl: string,
  path: string,
  opts: { method?: string; token?: string; body?: unknown } = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts.token) headers.Cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(opts.token)}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

/** Asserts double-entry balance: sum(debit) === sum(credit) for every txGroupId and overall. */
function assertLedgerBalanced(entries: readonly LedgerEntryDto[]): void {
  assert.ok(entries.length > 0, 'Expected at least one ledger entry.');
  const byGroup = new Map<string, { debit: bigint; credit: bigint }>();
  let totalDebit = 0n;
  let totalCredit = 0n;
  for (const e of entries) {
    const d = toUnits(e.debit);
    const c = toUnits(e.credit);
    assert.ok(d >= 0n && c >= 0n, 'Debit and credit must be non-negative.');
    assert.ok(d === 0n || c === 0n, 'Single ledger leg should not have both debit and credit.');
    const cur = byGroup.get(e.txGroupId) ?? { debit: 0n, credit: 0n };
    cur.debit += d;
    cur.credit += c;
    byGroup.set(e.txGroupId, cur);
    totalDebit += d;
    totalCredit += c;
  }
  for (const [groupId, totals] of byGroup.entries()) {
    assert.equal(
      totals.debit,
      totals.credit,
      `Unbalanced txGroupId ${groupId}: debit=${totals.debit} credit=${totals.credit}`,
    );
  }
  assert.equal(totalDebit, totalCredit, 'Grand total debits must equal grand total credits.');
}

// ============================================================================
// 1. Pure Risk & Pricing Math Tests
// ============================================================================

test('calculateExecutionPricing computes deterministic spread, volatility/size slippage, and asset commissions', () => {
  const buyNormal = calculateExecutionPricing(200, 'buy', 100, 'stocks', 1);
  const sellNormal = calculateExecutionPricing(200, 'sell', 100, 'stocks', 1);
  const buyHighVol = calculateExecutionPricing(200, 'buy', 100, 'stocks', 3);
  const buyLarge = calculateExecutionPricing(200, 'buy', 2000, 'stocks', 1);

  assert.ok(buyNormal.fillPrice > 200, 'Buy fill must include adverse spread + slippage above mid');
  assert.ok(sellNormal.fillPrice < 200, 'Sell fill must include adverse spread + slippage below mid');
  assert.equal(buyNormal.spreadCost, sellNormal.spreadCost);
  assert.equal(buyNormal.slippageCost, sellNormal.slippageCost);
  assert.ok(buyHighVol.slippageBps > buyNormal.slippageBps, 'Higher volatility increases slippage');
  assert.ok(buyLarge.slippageBps > buyNormal.slippageBps, 'Larger notional increases market-impact slippage');
  assert.equal(buyNormal.commission, 1, 'US stocks min commission is $1.00 for 100 shares');
  assert.equal(buyLarge.commission, 10, '2000 shares * $0.005 = $10.00');

  const cryptoFill = calculateExecutionPricing(50_000, 'buy', 0.5, 'crypto', 1);
  assert.ok(Math.abs(cryptoFill.commission - cryptoFill.notional * 0.001) < 1e-6);

  const fxFill = calculateExecutionPricing(1.1, 'sell', 10_000, 'forex', 1);
  assert.equal(fxFill.commission, 2, 'FX min commission is $2.00');

  assert.throws(() => calculateExecutionPricing(0, 'buy', 10, 'stocks'), RangeError);
  assert.throws(() => calculateExecutionPricing(100, 'buy', -5, 'stocks'), RangeError);
});

test('evaluatePreTradeRisk enforces kill switch, max position %, daily drawdown %, leverage, and allows risk-reduction', () => {
  const baseAccount = {
    killSwitchEngaged: false,
    equity: 100_000,
    dailyStartEquity: 100_000,
    maxPositionPct: 25,
    maxDailyDrawdownPct: 5,
    maxLeverage: 2,
  };

  // Kill switch
  const ks = evaluatePreTradeRisk(
    { ...baseAccount, killSwitchEngaged: true, killSwitchReason: 'Ops halt' },
    [],
    { symbol: 'AAPL', side: 'buy', qty: 10 },
    200,
  );
  assert.equal(ks.allowed, false);
  assert.equal(ks.code, 'KILL_SWITCH_ENGAGED');

  // Max position % (25% of $100k = $25k; 150 * $200 = $30k -> reject)
  const posReject = evaluatePreTradeRisk(
    baseAccount,
    [],
    { symbol: 'AAPL', side: 'buy', qty: 150 },
    200,
  );
  assert.equal(posReject.allowed, false);
  assert.equal(posReject.code, 'MAX_POSITION_EXCEEDED');

  // Max daily drawdown (equity down to $94k = 6% drawdown >= 5%)
  const ddReject = evaluatePreTradeRisk(
    { ...baseAccount, equity: 94_000 },
    [],
    { symbol: 'AAPL', side: 'buy', qty: 10 },
    200,
  );
  assert.equal(ddReject.allowed, false);
  assert.equal(ddReject.code, 'MAX_DAILY_DRAWDOWN');

  // Risk-reducing order MUST still be allowed even when daily drawdown limit is breached!
  const ddReduce = evaluatePreTradeRisk(
    { ...baseAccount, equity: 94_000 },
    [{ symbol: 'AAPL', side: 'long', qty: 50, avgEntryPrice: 200 }],
    { symbol: 'AAPL', side: 'sell', qty: 50 },
    190,
  );
  assert.equal(ddReduce.allowed, true);

  // Max leverage (2x = $200k; existing $190k + new $20k = $210k -> reject)
  const levReject = evaluatePreTradeRisk(
    baseAccount,
    [{ symbol: 'NVDA', side: 'long', qty: 1900, avgEntryPrice: 100 }],
    { symbol: 'AAPL', side: 'buy', qty: 100 },
    200,
  );
  assert.equal(levReject.allowed, false);
  assert.equal(levReject.code, 'MAX_LEVERAGE_EXCEEDED');
});

// ============================================================================
// 2. Market Fills, Position Lifecycle, Double-Entry Ledger & Notifications
// ============================================================================

test('market orders update positions (avg entry, partial close, flip, flat), balance double-entry ledger, and emit notifications', async () => {
  const env = await createTestEnv();
  try {
    const db = env.dbHandle.db;
    const bus = env.cacheBus;
    const { user } = await createTestUser(db, 'trader1@tvultra.test', 'Trader One');
    const acct = await ensureDefaultTradingAccount(user.id, db);
    assert.equal(acct.initialBalance, 100_000);

    const receivedNotifications: ExecutionNotificationEvent[] = [];
    const unsub = await bus.subscribe(userNotificationsChannel(user.id), (msg) => {
      receivedNotifications.push(JSON.parse(msg) as ExecutionNotificationEvent);
    });

    // 1. Open long 50 AAPL @ 200
    const buy1 = await submitOrder(
      user.id,
      {
        idempotencyKey: 'mkt-buy-1',
        symbol: 'AAPL',
        side: 'buy',
        orderType: 'market',
        qty: 50,
        referencePrice: 200,
      },
      { db, cacheBus: bus },
    );
    assert.equal(buy1.idempotentReplay, false);
    assert.equal(buy1.order.status, 'filled');
    assert.equal(buy1.fills.length, 1);
    assert.ok(buy1.fills[0].price > 200);
    assert.ok(buy1.fills[0].spreadCost > 0);
    assert.ok(buy1.fills[0].slippageCost > 0);
    assert.equal(buy1.fills[0].commission, 1);

    // 2. Add 50 AAPL @ 210 (weighted avg entry)
    const buy2 = await submitOrder(
      user.id,
      {
        idempotencyKey: 'mkt-buy-2',
        symbol: 'AAPL',
        side: 'buy',
        orderType: 'market',
        qty: 50,
        referencePrice: 210,
      },
      { db, cacheBus: bus },
    );
    assert.equal(buy2.order.status, 'filled');

    const snapAfterAdd = await getAccountSnapshot(user.id, undefined, { db, cacheBus: bus });
    assert.equal(snapAfterAdd.positions.length, 1);
    assert.equal(snapAfterAdd.positions[0].qty, 100);
    assert.equal(snapAfterAdd.positions[0].side, 'long');
    const expectedAvg = (50 * buy1.fills[0].price + 50 * buy2.fills[0].price) / 100;
    assert.ok(Math.abs(snapAfterAdd.positions[0].avgEntryPrice - expectedAvg) < 1e-5);

    // 3. Partial reduce: SELL 40 AAPL @ 220
    const sell1 = await submitOrder(
      user.id,
      {
        idempotencyKey: 'mkt-sell-1',
        symbol: 'AAPL',
        side: 'sell',
        orderType: 'market',
        qty: 40,
        referencePrice: 220,
      },
      { db, cacheBus: bus },
    );
    assert.ok(sell1.fills[0].realizedPnl > 0, 'Selling higher than avgEntry must realize positive PnL');

    // 4. Flip from long 60 -> short 20 via SELL 80 AAPL @ 225
    const flip = await submitOrder(
      user.id,
      {
        idempotencyKey: 'mkt-flip-1',
        symbol: 'AAPL',
        side: 'sell',
        orderType: 'market',
        qty: 80,
        referencePrice: 225,
      },
      { db, cacheBus: bus },
    );
    assert.equal(flip.order.status, 'filled');
    const snapFlipped = await getAccountSnapshot(user.id, undefined, { db, cacheBus: bus });
    assert.equal(snapFlipped.positions.length, 1);
    assert.equal(snapFlipped.positions[0].side, 'short');
    assert.equal(snapFlipped.positions[0].qty, 20);
    assert.equal(snapFlipped.positions[0].avgEntryPrice, flip.fills[0].price);

    // 5. Close short 20 @ 215 -> flat
    const closeShort = await submitOrder(
      user.id,
      {
        idempotencyKey: 'mkt-close-short',
        symbol: 'AAPL',
        side: 'buy',
        orderType: 'market',
        qty: 20,
        referencePrice: 215,
      },
      { db, cacheBus: bus },
    );
    assert.ok(closeShort.fills[0].realizedPnl > 0, 'Covering short lower than entry realizes profit');

    const finalSnap = await getAccountSnapshot(user.id, undefined, { db, cacheBus: bus });
    assert.equal(finalSnap.positions.length, 0, 'Position should be flat');
    assert.ok(finalSnap.account.cashBalance > 100_000, 'Profitable round-trips increase cash');
    assert.equal(finalSnap.account.equity, finalSnap.account.cashBalance);

    // Verify balanced double-entry ledger across ALL txGroupIds AND cash reconciliation
    const allLedger = await db
      .select()
      .from(ledgerEntries)
      .where(eq(ledgerEntries.accountId, acct.id));
    assertLedgerBalanced(
      allLedger.map((r) => ({
        ...r,
        orderId: r.orderId ?? null,
        fillId: r.fillId ?? null,
        memo: r.memo ?? null,
        createdAt: r.createdAt.toISOString(),
      })),
    );

    const cashLedgerUnits = allLedger
      .filter((r) => r.accountCode === 'CASH')
      .reduce((acc, r) => acc + toUnits(r.debit) - toUnits(r.credit), 0n);
    assert.equal(
      cashLedgerUnits,
      toUnits(finalSnap.account.cashBalance),
      'Double-entry CASH ledger balance must match tradingAccounts.cashBalance exactly',
    );

    // Audit trail & real-time notifications
    assert.ok(finalSnap.auditLogs.length >= 10, 'Every order transition must write immutable audit logs');
    assert.ok(
      receivedNotifications.filter((e) => e.type === 'order_filled').length === 5,
      'All 5 fills must publish execution notifications on CacheBus',
    );

    await unsub();
  } finally {
    await env.close();
  }
});

// ============================================================================
// 3. Limit, Stop, Stop-Limit & Bracket OCO Tick Matching
// ============================================================================

test('limit, stop, stop_limit, and bracket OCO legs trigger atomically on ticks and cancel sibling leg', async () => {
  const env = await createTestEnv();
  try {
    const db = env.dbHandle.db;
    const bus = env.cacheBus;
    const { user } = await createTestUser(db, 'bracket@tvultra.test', 'Bracket Trader');

    // Submit Limit BUY 50 AAPL @ 180 with SL 170 and TP 200
    const entry = await submitOrder(
      user.id,
      {
        idempotencyKey: 'bracket-entry-1',
        symbol: 'AAPL',
        side: 'buy',
        orderType: 'limit',
        qty: 50,
        limitPrice: 180,
        stopLoss: 170,
        takeProfit: 200,
      },
      { db, cacheBus: bus },
    );
    assert.equal(entry.order.status, 'open');
    assert.equal(entry.fills.length, 0);
    assert.equal(entry.childOrders.length, 0);

    // Tick above limit (185) -> does not fill
    const noTrigger = await triggerPendingOrdersOnTick(
      { symbol: 'AAPL', price: 185 },
      { db, cacheBus: bus },
    );
    assert.equal(noTrigger.filled.length, 0);

    // Tick at 179.5 -> triggers limit BUY at <= 180 and spawns SL (170) & TP (200) bracket children
    const entryFill = await triggerPendingOrdersOnTick(
      { symbol: 'AAPL', price: 179.5 },
      { db, cacheBus: bus },
    );
    assert.equal(entryFill.filled.length, 1);
    assert.equal(entryFill.filled[0].id, entry.order.id);
    assert.ok((entryFill.filled[0].avgFillPrice ?? 999) <= 180);

    const snapArmed = await getAccountSnapshot(user.id, undefined, { db, cacheBus: bus });
    assert.equal(snapArmed.positions.length, 1);
    assert.equal(snapArmed.positions[0].qty, 50);
    const childLegs = snapArmed.orders.filter((o) => o.parentOrderId === entry.order.id);
    assert.equal(childLegs.length, 2, 'Must spawn both SL and TP child bracket orders');
    const slOrder = childLegs.find((o) => o.bracketRole === 'stop_loss')!;
    const tpOrder = childLegs.find((o) => o.bracketRole === 'take_profit')!;
    assert.equal(slOrder.status, 'open');
    assert.equal(slOrder.orderType, 'stop');
    assert.equal(slOrder.stopPrice, 170);
    assert.equal(tpOrder.status, 'open');
    assert.equal(tpOrder.orderType, 'limit');
    assert.equal(tpOrder.limitPrice, 200);

    // Tick hits Take-Profit @ 201 -> fills TP leg & cancels OCO sibling SL leg atomically!
    const tpHit = await triggerPendingOrdersOnTick(
      { symbol: 'AAPL', price: 201 },
      { db, cacheBus: bus },
    );
    assert.equal(tpHit.filled.length, 1);
    assert.equal(tpHit.filled[0].id, tpOrder.id);
    assert.equal(tpHit.cancelled.length, 1);
    assert.equal(tpHit.cancelled[0].id, slOrder.id);
    assert.equal(tpHit.cancelled[0].status, 'cancelled');

    const snapAfterTp = await getAccountSnapshot(user.id, undefined, { db, cacheBus: bus });
    assert.equal(snapAfterTp.positions.length, 0);
    const slAfter = snapAfterTp.orders.find((o) => o.id === slOrder.id)!;
    assert.equal(slAfter.status, 'cancelled');
    assertLedgerBalanced(snapAfterTp.ledger);

    // Test Stop-Limit conversion + subsequent fill: BUY stop 105 / limit 106 on MSFT
    const stopLimit = await submitOrder(
      user.id,
      {
        idempotencyKey: 'stop-limit-msft',
        symbol: 'MSFT',
        side: 'buy',
        orderType: 'stop_limit',
        qty: 20,
        stopPrice: 105,
        limitPrice: 106,
      },
      { db, cacheBus: bus },
    );
    assert.equal(stopLimit.order.status, 'open');

    // Gap above limit (108): stop triggered (>=105) but limit (<=106) not satisfied -> converts to working limit
    const converted = await triggerPendingOrdersOnTick(
      { symbol: 'MSFT', price: 108 },
      { db, cacheBus: bus },
    );
    assert.equal(converted.filled.length, 0);
    assert.equal(converted.converted.length, 1);
    assert.equal(converted.converted[0].orderType, 'limit');

    // Pullback to 105.5 -> converted limit order now fills at <= 106
    const filledAfterPullback = await triggerPendingOrdersOnTick(
      { symbol: 'MSFT', price: 105.5 },
      { db, cacheBus: bus },
    );
    assert.equal(filledAfterPullback.filled.length, 1);
    assert.equal(filledAfterPullback.filled[0].id, stopLimit.order.id);
  } finally {
    await env.close();
  }
});

// ============================================================================
// 4. Idempotency Replay (Zero Double Fill)
// ============================================================================

test('duplicate idempotencyKey replays original order and fills without double-executing', async () => {
  const env = await createTestEnv();
  try {
    const db = env.dbHandle.db;
    const bus = env.cacheBus;
    const { user, sessionToken } = await createTestUser(db, 'idem@tvultra.test', 'Idem Trader');

    const payload = {
      idempotencyKey: 'unique-key-abc-123',
      symbol: 'NVDA',
      side: 'buy' as const,
      orderType: 'market' as const,
      qty: 10,
      referencePrice: 120,
    };

    const first = await apiJson<{
      ok: boolean;
      order: { id: string; status: string };
      fills: Array<{ id: string }>;
      idempotentReplay: boolean;
    }>(env.baseUrl, '/api/execution/orders', { method: 'POST', token: sessionToken, body: payload });
    assert.equal(first.status, 201);
    assert.equal(first.data.ok, true);
    assert.equal(first.data.idempotentReplay, false);
    assert.equal(first.data.fills.length, 1);

    const snap1 = await getAccountSnapshot(user.id, undefined, { db, cacheBus: bus });

    // Replay same key over HTTP -> 200 idempotentReplay: true, zero duplicate fill or ledger rows
    const second = await apiJson<{
      ok: boolean;
      order: { id: string; status: string };
      fills: Array<{ id: string }>;
      idempotentReplay: boolean;
    }>(env.baseUrl, '/api/execution/orders', { method: 'POST', token: sessionToken, body: payload });
    assert.equal(second.status, 200);
    assert.equal(second.data.idempotentReplay, true);
    assert.equal(second.data.order.id, first.data.order.id);
    assert.equal(second.data.fills[0].id, first.data.fills[0].id);

    const snap2 = await getAccountSnapshot(user.id, undefined, { db, cacheBus: bus });
    assert.equal(snap2.positions[0].qty, 10);
    assert.equal(snap2.fills.length, snap1.fills.length);
    assert.equal(snap2.ledger.length, snap1.ledger.length);
    assert.equal(snap2.account.cashBalance, snap1.account.cashBalance);
  } finally {
    await env.close();
  }
});

// ============================================================================
// 5. Risk Rejections (Max Position %, Max Daily Drawdown %, Max Leverage)
// ============================================================================

test('pre-trade risk engine rejects oversized, over-leveraged, and drawdown-breached orders with immutable audit logs', async () => {
  const env = await createTestEnv();
  try {
    const db = env.dbHandle.db;
    const bus = env.cacheBus;
    const { user } = await createTestUser(db, 'risk@tvultra.test', 'Risk Trader');
    const acct = await ensureDefaultTradingAccount(user.id, db);

    // 1. Max position % rejection (default 25% of $100k = $25k; try $30k)
    const oversized = await submitOrder(
      user.id,
      {
        idempotencyKey: 'risk-oversized',
        symbol: 'AAPL',
        side: 'buy',
        orderType: 'market',
        qty: 150,
        referencePrice: 200,
      },
      { db, cacheBus: bus },
    );
    assert.equal(oversized.order.status, 'rejected');
    assert.match(oversized.order.rejectReason ?? '', /MAX_POSITION_EXCEEDED/);
    assert.equal(oversized.fills.length, 0);

    // 2. Max leverage rejection: raise maxPositionPct to 90%, set maxLeverage to 1.2x
    await updateRiskLimits(
      user.id,
      acct.id,
      { maxPositionPct: 90, maxLeverage: 1.2 },
      { db, cacheBus: bus },
    );
    const pos1 = await submitOrder(
      user.id,
      {
        idempotencyKey: 'risk-lev-1',
        symbol: 'AAPL',
        side: 'buy',
        orderType: 'market',
        qty: 400,
        referencePrice: 200, // $80k notional (<= 90% pos, <= 120% leverage)
      },
      { db, cacheBus: bus },
    );
    assert.equal(pos1.order.status, 'filled');

    const overLev = await submitOrder(
      user.id,
      {
        idempotencyKey: 'risk-lev-2',
        symbol: 'MSFT',
        side: 'buy',
        orderType: 'market',
        qty: 250,
        referencePrice: 200, // +$50k => $130k gross > 1.2 * $100k
      },
      { db, cacheBus: bus },
    );
    assert.equal(overLev.order.status, 'rejected');
    assert.match(overLev.order.rejectReason ?? '', /MAX_LEVERAGE_EXCEEDED/);

    // 3. Max daily drawdown rejection: lower maxDailyDrawdownPct to 5% and mark AAPL down -> equity < $95k
    await updateRiskLimits(user.id, acct.id, { maxDailyDrawdownPct: 5 }, { db, cacheBus: bus });
    await db
      .update(tradingAccounts)
      .set({ dailyStartEquity: 100_000 })
      .where(eq(tradingAccounts.id, acct.id));

    // Provide a live mark quote for AAPL at $180 => unrealized loss ~$8,000 => ~8% daily drawdown >= 5%
    const ddBlocked = await submitOrder(
      user.id,
      {
        idempotencyKey: 'risk-dd-block',
        symbol: 'NVDA',
        side: 'buy',
        orderType: 'market',
        qty: 10,
        referencePrice: 100,
      },
      {
        db,
        cacheBus: bus,
        quoteProvider: async (sym) => (sym === 'AAPL' ? { price: 180 } : null),
      },
    );
    assert.equal(ddBlocked.order.status, 'rejected');
    assert.match(ddBlocked.order.rejectReason ?? '', /MAX_DAILY_DRAWDOWN/);

    // Verify immutable audit trail contains risk_engine rejections
    const snap = await getAccountSnapshot(user.id, acct.id, { db, cacheBus: bus });
    const riskAudits = snap.auditLogs.filter(
      (a) => a.actor === 'risk_engine' && a.toStatus === 'rejected',
    );
    assert.equal(riskAudits.length, 3);
  } finally {
    await env.close();
  }
});

// ============================================================================
// 6. Emergency Kill Switch
// ============================================================================

test('Kill Switch cancels open orders, kills running bots, flattens positions, blocks trades, and can be reset', async () => {
  const env = await createTestEnv();
  try {
    const db = env.dbHandle.db;
    const bus = env.cacheBus;
    const { user } = await createTestUser(db, 'killswitch@tvultra.test', 'Ops Trader');
    const acct = await ensureDefaultTradingAccount(user.id, db);

    const notifications: ExecutionNotificationEvent[] = [];
    const unsub = await bus.subscribe(userNotificationsChannel(user.id), (msg) => {
      notifications.push(JSON.parse(msg) as ExecutionNotificationEvent);
    });

    // Open a position, submit an open limit order, and start a running bot
    await submitOrder(
      user.id,
      {
        idempotencyKey: 'ks-open-pos',
        symbol: 'AAPL',
        side: 'buy',
        orderType: 'market',
        qty: 50,
        referencePrice: 200,
      },
      { db, cacheBus: bus },
    );
    const workingLimit = await submitOrder(
      user.id,
      {
        idempotencyKey: 'ks-open-limit',
        symbol: 'MSFT',
        side: 'buy',
        orderType: 'limit',
        qty: 10,
        limitPrice: 300,
      },
      { db, cacheBus: bus },
    );
    assert.equal(workingLimit.order.status, 'open');

    const bot = await createBot(
      user.id,
      { name: 'Momentum Bot', symbol: 'AAPL', timeframe: '15m', status: 'running' },
      { db },
    );
    assert.equal(bot.status, 'running');

    // Engage Kill Switch with flattenPositions: true
    const ksRes = await engageKillSwitch(user.id, acct.id, 'Volatility spike halt', {
      db,
      cacheBus: bus,
      flattenPositions: true,
      latestPrices: { AAPL: 202 },
    });
    assert.equal(ksRes.account.killSwitchEngaged, true);
    assert.equal(ksRes.account.killSwitchReason, 'Volatility spike halt');
    assert.equal(ksRes.cancelledOrders.length, 1);
    assert.equal(ksRes.cancelledOrders[0].id, workingLimit.order.id);
    assert.equal(ksRes.killedBots.length, 1);
    assert.equal(ksRes.killedBots[0].status, 'killed');
    assert.equal(ksRes.flattenOrders.length, 1);
    assert.equal(ksRes.flattenOrders[0].status, 'filled');

    // Position is flat & ledger remains balanced
    const snapKilled = await getAccountSnapshot(user.id, acct.id, { db, cacheBus: bus });
    assert.equal(snapKilled.positions.length, 0);
    assertLedgerBalanced(snapKilled.ledger);

    // Subsequent orders must be rejected & starting bots must fail with 409 KILL_SWITCH_ENGAGED
    const blocked = await submitOrder(
      user.id,
      {
        idempotencyKey: 'ks-after-block',
        symbol: 'AAPL',
        side: 'buy',
        orderType: 'market',
        qty: 5,
        referencePrice: 200,
      },
      { db, cacheBus: bus },
    );
    assert.equal(blocked.order.status, 'rejected');
    assert.match(blocked.order.rejectReason ?? '', /KILL_SWITCH_ENGAGED/);

    await assert.rejects(
      () => updateBotStatus(user.id, bot.id, 'running', { db }),
      (err: unknown) => err instanceof ExecutionError && err.code === 'KILL_SWITCH_ENGAGED' && err.statusCode === 409,
    );

    assert.ok(notifications.some((n) => n.type === 'kill_switch_engaged'));

    // Reset Kill Switch -> trading & bot restart work again
    const resetAcct = await resetKillSwitch(user.id, acct.id, { db, cacheBus: bus });
    assert.equal(resetAcct.killSwitchEngaged, false);
    const resumedBot = await updateBotStatus(user.id, bot.id, 'running', { db });
    assert.equal(resumedBot.status, 'running');
    const postResetOrder = await submitOrder(
      user.id,
      {
        idempotencyKey: 'ks-post-reset',
        symbol: 'AAPL',
        side: 'buy',
        orderType: 'market',
        qty: 5,
        referencePrice: 200,
      },
      { db, cacheBus: bus },
    );
    assert.equal(postResetOrder.order.status, 'filled');

    await unsub();
  } finally {
    await env.close();
  }
});

// ============================================================================
// 7. Mandatory confirmedByUser Gate & Multi-Broker Adapters
// ============================================================================

test('enforces HTTP 409 CONFIRMATION_REQUIRED for AI agent and live broker orders, plus broker adapter auth/signing/SSRF', async () => {
  const env = await createTestEnv();
  try {
    const db = env.dbHandle.db;
    const bus = env.cacheBus;
    const { user, sessionToken } = await createTestUser(db, 'live@tvultra.test', 'Live Trader');
    const acct = await ensureDefaultTradingAccount(user.id, db);

    // 1. AI agent order without confirmedByUser -> HTTP 409 CONFIRMATION_REQUIRED
    const agentBlocked = await apiJson<{ ok: boolean; code: string }>(
      env.baseUrl,
      '/api/execution/orders',
      {
        method: 'POST',
        token: sessionToken,
        body: {
          idempotencyKey: 'agent-no-confirm',
          symbol: 'AAPL',
          side: 'buy',
          orderType: 'market',
          qty: 5,
          referencePrice: 200,
          actor: 'agent',
        },
      },
    );
    assert.equal(agentBlocked.status, 409);
    assert.equal(agentBlocked.data.code, 'CONFIRMATION_REQUIRED');

    // Same AI agent order WITH confirmedByUser: true -> 201 filled
    const agentConfirmed = await apiJson<{ ok: boolean; order: { status: string } }>(
      env.baseUrl,
      '/api/execution/orders',
      {
        method: 'POST',
        token: sessionToken,
        body: {
          idempotencyKey: 'agent-confirmed',
          symbol: 'AAPL',
          side: 'buy',
          orderType: 'market',
          qty: 5,
          referencePrice: 200,
          actor: 'agent',
          confirmedByUser: true,
        },
      },
    );
    assert.equal(agentConfirmed.status, 201);
    assert.equal(agentConfirmed.data.order.status, 'filled');

    // Flatten before switching broker mode
    await submitOrder(
      user.id,
      {
        idempotencyKey: 'flatten-before-live',
        symbol: 'AAPL',
        side: 'sell',
        orderType: 'market',
        qty: 5,
        referencePrice: 200,
      },
      { db, cacheBus: bus },
    );

    // 2. Unconfigured broker rejects with BROKER_NOT_CONFIGURED (422)
    await assert.rejects(
      () => switchBrokerMode(user.id, acct.id, { mode: 'live', brokerId: 'alpaca' }, { db, cacheBus: bus }),
      (err: unknown) => err instanceof ExecutionError && err.code === 'BROKER_NOT_CONFIGURED' && err.statusCode === 422,
    );

    // 3. Configure encrypted Alpaca broker secret and switch to live mode
    await upsertUserSecret(
      user.id,
      {
        providerId: 'alpaca',
        category: 'broker',
        apiKey: 'PK_TEST_KEY',
        apiSecret: 'SK_TEST_SECRET',
      },
      { db },
    );
    const switched = await switchBrokerMode(
      user.id,
      acct.id,
      { mode: 'live', brokerId: 'alpaca' },
      { db, cacheBus: bus },
    );
    assert.equal(switched.mode, 'live');
    assert.equal(switched.brokerId, 'alpaca');

    // Live order WITHOUT confirmedByUser -> HTTP 409 CONFIRMATION_REQUIRED
    const liveBlocked = await apiJson<{ ok: boolean; code: string }>(
      env.baseUrl,
      '/api/execution/orders',
      {
        method: 'POST',
        token: sessionToken,
        body: {
          idempotencyKey: 'live-no-confirm',
          symbol: 'AAPL',
          side: 'buy',
          orderType: 'limit',
          qty: 5,
          limitPrice: 195,
        },
      },
    );
    assert.equal(liveBlocked.status, 409);
    assert.equal(liveBlocked.data.code, 'CONFIRMATION_REQUIRED');

    // Live order WITH confirmedByUser -> calls Alpaca REST API & records fill
    let alpacaCalledUrl = '';
    let alpacaKeyHeader = '';
    const mockAlpacaFetch: FetchLike = async (url, init) => {
      alpacaCalledUrl = url;
      const h = (init?.headers ?? {}) as Record<string, string>;
      alpacaKeyHeader = h['APCA-API-KEY-ID'] ?? '';
      return new Response(
        JSON.stringify({
          id: 'alpaca-ord-999',
          status: 'filled',
          filled_qty: '5',
          filled_avg_price: '194.50',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };
    const liveFilled = await submitOrder(
      user.id,
      {
        idempotencyKey: 'live-confirmed-1',
        symbol: 'AAPL',
        side: 'buy',
        orderType: 'limit',
        qty: 5,
        limitPrice: 195,
        confirmedByUser: true,
      },
      { db, cacheBus: bus, fetchFn: mockAlpacaFetch },
    );
    assert.equal(alpacaCalledUrl, 'https://api.alpaca.markets/v2/orders');
    assert.equal(alpacaKeyHeader, 'PK_TEST_KEY');
    assert.equal(liveFilled.order.status, 'filled');
    assert.equal(liveFilled.order.brokerOrderId, 'alpaca-ord-999');
    assert.equal(liveFilled.fills[0].price, 194.5);

    // 4. Binance HMAC-SHA256 signing verification
    await upsertUserSecret(
      user.id,
      {
        providerId: 'binance',
        category: 'broker',
        apiKey: 'BN_KEY_123',
        apiSecret: 'BN_SECRET_XYZ',
      },
      { db },
    );
    let capturedBinanceUrl = '';
    let capturedBinanceKey = '';
    const binanceAdapter = new BinanceBrokerAdapter({
      userId: user.id,
      mode: 'live',
      db,
      now: () => 1_700_000_000_000,
      fetchFn: async (url, init) => {
        capturedBinanceUrl = url;
        capturedBinanceKey = ((init?.headers ?? {}) as Record<string, string>)['X-MBX-APIKEY'] ?? '';
        return new Response(
          JSON.stringify({
            orderId: 424242,
            status: 'FILLED',
            executedQty: '0.1',
            cummulativeQuoteQty: '6500.0',
            fills: [{ price: '65000', qty: '0.1', commission: '6.5', commissionAsset: 'USDT' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });
    const bnRes = await binanceAdapter.submitOrder({
      userId: user.id,
      accountId: acct.id,
      orderId: 'ord-bn-1',
      clientOrderId: 'tvu_test_bn',
      symbol: 'BTCUSDT',
      side: 'buy',
      orderType: 'market',
      qty: 0.1,
      assetClass: 'crypto',
    });
    assert.equal(bnRes.status, 'filled');
    assert.equal(bnRes.brokerOrderId, '424242');
    assert.equal(bnRes.fill?.price, 65_000);
    assert.equal(bnRes.fill?.commission, 6.5);
    assert.equal(capturedBinanceKey, 'BN_KEY_123');
    const parsedBnUrl = new URL(capturedBinanceUrl);
    const sig = parsedBnUrl.searchParams.get('signature');
    parsedBnUrl.searchParams.delete('signature');
    assert.equal(sig, signBinanceQuery(parsedBnUrl.searchParams.toString(), 'BN_SECRET_XYZ'));

    // 5. IBKR SSRF protection blocks private/loopback gateway URLs and allows public HTTPS
    const ibkrSsrfUser = await createTestUser(db, 'ibkr@tvultra.test', 'IBKR Trader');
    await upsertUserSecret(
      ibkrSsrfUser.user.id,
      {
        providerId: 'ibkr',
        category: 'broker',
        apiKey: 'IBKR_TOKEN',
        baseUrl: 'https://ibkr.example.com',
        config: { accountId: 'U1234567', conids: { AAPL: 265598 } },
      },
      { db, dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }] },
    );

    // DNS rebinding to private RFC1918 IP must throw SsrfBlockedError
    const ibkrBlocked = new IbkrBrokerAdapter({
      userId: ibkrSsrfUser.user.id,
      mode: 'live',
      db,
      dnsLookup: async () => [{ address: '10.0.0.5', family: 4 }],
    });
    await assert.rejects(() => ibkrBlocked.assertConfigured(), SsrfBlockedError);

    // Public DNS + precautionary reply confirmation succeeds
    let replyConfirmed = false;
    const ibkrOk = new IbkrBrokerAdapter({
      userId: ibkrSsrfUser.user.id,
      mode: 'live',
      db,
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchFn: async (url) => {
        if (url.includes('/iserver/reply/')) {
          replyConfirmed = true;
          return new Response(JSON.stringify([{ order_id: 'ibkr-77', order_status: 'Submitted' }]), {
            status: 200,
          });
        }
        return new Response(JSON.stringify([{ id: 'reply-1', message: ['Confirm size'] }]), {
          status: 200,
        });
      },
    });
    const ibkrRes = await ibkrOk.submitOrder({
      userId: ibkrSsrfUser.user.id,
      accountId: 'acc',
      orderId: 'o1',
      clientOrderId: 'tvu_ibkr',
      symbol: 'AAPL',
      side: 'buy',
      orderType: 'limit',
      qty: 10,
      limitPrice: 190,
      assetClass: 'stocks',
    });
    assert.equal(replyConfirmed, true);
    assert.equal(ibkrRes.status, 'open');
    assert.equal(ibkrRes.brokerOrderId, 'ibkr-77');

    // Alpaca unconfigured healthCheck reports configured: false gracefully
    const unconfAlpaca = new AlpacaBrokerAdapter({ userId: ibkrSsrfUser.user.id, mode: 'live', db });
    const health = await unconfAlpaca.healthCheck();
    assert.equal(health.ok, false);
    assert.equal(health.configured, false);
  } finally {
    await env.close();
  }
});

// ============================================================================
// 8. Multi-Tenant User A vs User B Isolation (Execution & Migrated Paper Routes)
// ============================================================================

test('enforces strict User A vs User B isolation across /api/execution/* and Postgres-backed /api/paper/*', async () => {
  const env = await createTestEnv();
  try {
    const db = env.dbHandle.db;
    const userA = await createTestUser(db, 'alice@tvultra.test', 'Alice');
    const userB = await createTestUser(db, 'bob@tvultra.test', 'Bob');

    // Unauthenticated call -> 401
    const unauth = await apiJson(env.baseUrl, '/api/execution/account');
    assert.equal(unauth.status, 401);

    // User A submits an open limit order, executes a market trade via /api/paper/manual-trade, and creates a bot
    const orderA = await apiJson<{ ok: boolean; order: { id: string; accountId: string } }>(
      env.baseUrl,
      '/api/execution/orders',
      {
        method: 'POST',
        token: userA.sessionToken,
        body: {
          idempotencyKey: 'alice-limit-1',
          symbol: 'AAPL',
          side: 'buy',
          orderType: 'limit',
          qty: 20,
          limitPrice: 175,
        },
      },
    );
    assert.equal(orderA.status, 201);

    const botA = await apiJson<{ ok: boolean; bot: { id: string } }>(
      env.baseUrl,
      '/api/execution/bots',
      {
        method: 'POST',
        token: userA.sessionToken,
        body: { name: 'Alice Bot', symbol: 'AAPL', timeframe: '15m', status: 'paused' },
      },
    );
    assert.equal(botA.status, 201);

    const paperTradeA = await apiJson<{ ok: boolean; state: PaperAccountState }>(
      env.baseUrl,
      '/api/paper/manual-trade',
      {
        method: 'POST',
        token: userA.sessionToken,
        body: { symbol: 'MSFT', side: 'long', quantity: 10, livePrice: 400 },
      },
    );
    assert.equal(paperTradeA.status, 200);
    assert.equal(paperTradeA.data.ok, true);
    assert.equal(paperTradeA.data.state.positions.length, 1);
    assert.equal(paperTradeA.data.state.positions[0].symbol, 'MSFT');

    // User B fetches /api/execution/account and /api/paper/state -> completely isolated ($100k, 0 orders/positions/bots)
    const snapB = await apiJson<{ ok: boolean } & ExecutionAccountSnapshot>(
      env.baseUrl,
      '/api/execution/account',
      { token: userB.sessionToken },
    );
    assert.equal(snapB.status, 200);
    assert.equal(snapB.data.account.userId, userB.user.id);
    assert.equal(snapB.data.account.cashBalance, 100_000);
    assert.equal(snapB.data.positions.length, 0);
    assert.equal(snapB.data.orders.length, 0);
    assert.equal(snapB.data.bots.length, 0);

    const paperStateB = await apiJson<{ ok: boolean; state: PaperAccountState }>(
      env.baseUrl,
      '/api/paper/state',
      { token: userB.sessionToken },
    );
    assert.equal(paperStateB.status, 200);
    assert.equal(paperStateB.data.state.positions.length, 0);
    assert.equal(paperStateB.data.state.cash, 100_000);

    // User B cannot access User A's accountId, cancel User A's order, or modify/delete User A's bot
    const crossAcct = await apiJson(
      env.baseUrl,
      `/api/execution/account?accountId=${encodeURIComponent(orderA.data.order.accountId)}`,
      { token: userB.sessionToken },
    );
    assert.equal(crossAcct.status, 404);

    const crossCancel = await apiJson(
      env.baseUrl,
      `/api/execution/orders/${encodeURIComponent(orderA.data.order.id)}`,
      { method: 'DELETE', token: userB.sessionToken },
    );
    assert.equal(crossCancel.status, 404);

    const crossBotPatch = await apiJson(
      env.baseUrl,
      `/api/execution/bots/${encodeURIComponent(botA.data.bot.id)}`,
      { method: 'PATCH', token: userB.sessionToken, body: { status: 'running' } },
    );
    assert.equal(crossBotPatch.status, 404);

    const crossBotDelete = await apiJson(
      env.baseUrl,
      `/api/execution/bots/${encodeURIComponent(botA.data.bot.id)}`,
      { method: 'DELETE', token: userB.sessionToken },
    );
    assert.equal(crossBotDelete.status, 404);

    // Service-level direct cancelOrder isolation check
    await assert.rejects(
      () => cancelOrder(userB.user.id, orderA.data.order.id, { db, cacheBus: env.cacheBus }),
      (err: unknown) => err instanceof ExecutionError && err.statusCode === 404,
    );

    // User A's resources are still intact and User A can cancel their own order
    const ownCancel = await apiJson<{ ok: boolean; order: { status: string } }>(
      env.baseUrl,
      `/api/execution/orders/${encodeURIComponent(orderA.data.order.id)}`,
      { method: 'DELETE', token: userA.sessionToken },
    );
    assert.equal(ownCancel.status, 200);
    assert.equal(ownCancel.data.order.status, 'cancelled');

    const botsA = await listBots(userA.user.id, { db });
    assert.equal(botsA.length, 1);
    const botsB = await listBots(userB.user.id, { db });
    assert.equal(botsB.length, 0);
  } finally {
    await env.close();
  }
});
