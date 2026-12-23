import assert from 'node:assert/strict';
import test from 'node:test';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { createCacheBus, type CacheBus } from '../cache/redisBus.js';
import { createDb, runMigrations, type AppDb, type DbHandle } from '../db/client.js';
import { fills, ledgerEntries, orders, positions, tradingAccounts, tradingBots } from '../db/schema.js';
import { registerUser } from '../services/authService.js';
import {
  createBot,
  engageKillSwitch,
  ensureDefaultTradingAccount,
  parseDecimalUnits,
  submitOrder,
  toUnits,
  updateBot,
} from './executionService.js';

/**
 * Concurrency stress tests against real DB transactions.
 * Default: ephemeral PGlite (single connection, transactions queue).
 * Set STRESS_DATABASE_URL=postgresql://... to run the identical suite on real PostgreSQL
 * (true multi-connection row-lock contention). Tests use fresh users, so they are safe on a scratch DB only.
 */
let handle: DbHandle;
let db: AppDb;
let bus: CacheBus;
let userSeq = 0;
const PRICE = 100;
const quoteProvider = async () => ({ price: PRICE });

test.before(async () => {
  const url = process.env.STRESS_DATABASE_URL?.trim();
  handle = url ? createDb({ databaseUrl: url }) : createDb({ memory: true });
  await runMigrations(handle);
  db = handle.db;
  bus = createCacheBus({ mode: 'memory' });
});

test.after(async () => {
  await bus.close();
  await handle.close();
});

async function newAccount(): Promise<{ userId: string; accountId: string }> {
  userSeq += 1;
  const { user } = await registerUser(
    { email: `stress${userSeq}-${Date.now()}@tvultra.test`, password: 'StrongPassword!123', displayName: `Stress ${userSeq}` },
    db,
  );
  const acct = await ensureDefaultTradingAccount(user.id, db);
  return { userId: user.id, accountId: acct.id };
}

function buy(userId: string, key: string, qty: number, side: 'buy' | 'sell' = 'buy') {
  return submitOrder(
    userId,
    { idempotencyKey: key, symbol: 'AAPL', side, orderType: 'market', qty },
    { db, cacheBus: bus, quoteProvider },
  );
}

/** Core invariants that must hold after any amount of concurrent activity. */
async function assertInvariants(accountId: string): Promise<void> {
  const [totals] = await db
    .select({
      d: sql<string>`coalesce(sum(${ledgerEntries.debit}), 0)::text`,
      c: sql<string>`coalesce(sum(${ledgerEntries.credit}), 0)::text`,
    })
    .from(ledgerEntries)
    .where(eq(ledgerEntries.accountId, accountId));
  assert.equal(parseDecimalUnits(totals.d), parseDecimalUnits(totals.c), 'sum(debit) === sum(credit)');

  const unbalanced = await db
    .select({ g: ledgerEntries.txGroupId })
    .from(ledgerEntries)
    .where(eq(ledgerEntries.accountId, accountId))
    .groupBy(ledgerEntries.txGroupId)
    .having(sql`sum(${ledgerEntries.debit}) <> sum(${ledgerEntries.credit})`);
  assert.equal(unbalanced.length, 0, 'every journal group balances');

  const [acct] = await db.select().from(tradingAccounts).where(eq(tradingAccounts.id, accountId));
  assert.ok(acct.buyingPower >= 0, `buying power never negative (got ${acct.buyingPower})`);

  const [cash] = await db
    .select({ bal: sql<string>`coalesce(sum(${ledgerEntries.debit}) - sum(${ledgerEntries.credit}), 0)::text` })
    .from(ledgerEntries)
    .where(and(eq(ledgerEntries.accountId, accountId), eq(ledgerEntries.accountCode, 'CASH')));
  const [entryCount] = await db.select({ n: sql<number>`count(*)::int`}).from(ledgerEntries).where(eq(ledgerEntries.accountId, accountId));
  // The opening deposit is seeded lazily on the first journal post, so an untouched account has no ledger yet.
  if (entryCount.n > 0) {
    assert.equal(parseDecimalUnits(cash.bal), toUnits(acct.cashBalance), 'cash balance equals ledger CASH');
  }

  const fillRows = await db.select().from(fills).where(eq(fills.accountId, accountId));
  const orderRows = await db.select().from(orders).where(eq(orders.accountId, accountId));
  for (const o of orderRows) {
    const sum = fillRows.filter((f) => f.orderId === o.id).reduce((a, f) => a + f.qty, 0);
    assert.ok(Math.abs(sum - o.filledQty) < 1e-6, `order ${o.id} filledQty equals sum of its fills`);
    assert.ok(o.filledQty <= o.qty + 1e-9, 'no overfill');
  }
  const net = new Map<string, number>();
  for (const f of fillRows) net.set(f.symbol, (net.get(f.symbol) ?? 0) + (f.side === 'buy' ? f.qty : -f.qty));
  const posRows = await db.select().from(positions).where(eq(positions.accountId, accountId));
  for (const [symbol, qty] of net) {
    const p = posRows.find((x) => x.symbol === symbol);
    const signed = p ? (p.side === 'short' ? -p.qty : p.qty) : 0;
    assert.ok(Math.abs(signed - qty) < 1e-6, `position ${symbol} equals net fills (${signed} vs ${qty})`);
  }
}

test('same idempotencyKey submitted 20x in parallel yields exactly one order, one fill, 19 replays', async () => {
  const { userId, accountId } = await newAccount();
  const results = await Promise.all(Array.from({ length: 20 }, () => buy(userId, 'same-key-1', 10)));

  assert.equal(results.filter((r) => !r.idempotentReplay).length, 1);
  assert.equal(results.filter((r) => r.idempotentReplay).length, 19);
  assert.equal(new Set(results.map((r) => r.order.id)).size, 1);

  const orderRows = await db.select().from(orders).where(eq(orders.accountId, accountId));
  const fillRows = await db.select().from(fills).where(eq(fills.accountId, accountId));
  assert.equal(orderRows.length, 1);
  assert.equal(fillRows.length, 1, 'no double fill');
  assert.equal(fillRows[0].qty, 10);
  await assertInvariants(accountId);
});

test('20 parallel submits with different idempotency keys all fill once and aggregate exactly', async () => {
  const { userId, accountId } = await newAccount();
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => buy(userId, `diff-key-${i}`, 10)));

  assert.ok(results.every((r) => r.order.status === 'filled' && r.fills.length === 1 && !r.idempotentReplay));
  const fillRows = await db.select().from(fills).where(eq(fills.accountId, accountId));
  assert.equal(fillRows.length, 20);
  const [pos] = await db.select().from(positions).where(eq(positions.accountId, accountId));
  assert.equal(pos.qty, 200);
  await assertInvariants(accountId);
});

test('mixed parallel duplicates: 10 keys x 3 submits each produce 10 orders and 10 fills', async () => {
  const { userId, accountId } = await newAccount();
  const calls = Array.from({ length: 30 }, (_, i) => buy(userId, `mixed-${i % 10}`, 5));
  await Promise.all(calls);
  const fillRows = await db.select().from(fills).where(eq(fills.accountId, accountId));
  assert.equal(fillRows.length, 10);
  const [pos] = await db.select().from(positions).where(eq(positions.accountId, accountId));
  assert.equal(pos.qty, 50);
  await assertInvariants(accountId);
});

test('parallel oversized buys cannot exceed the max-position limit or push buying power negative', async () => {
  const { userId, accountId } = await newAccount();
  // 12 x (100 qty * $100 = $10k) against a 25% ($25k) position cap -> at most 2 may fill.
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) => buy(userId, `big-${i}`, 100)));
  const filled = results.filter((r) => r.order.status === 'filled');
  const rejected = results.filter((r) => r.order.status === 'rejected');
  assert.ok(filled.length >= 1 && filled.length <= 2, `filled=${filled.length}`);
  assert.equal(filled.length + rejected.length, 12);
  await assertInvariants(accountId);
});

test('parallel partial closes: 10 x sell 10 against a 100 long closes exactly flat, never double-closes', async () => {
  const { userId, accountId } = await newAccount();
  await buy(userId, 'open-long', 100);
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) => buy(userId, `close-${i}`, 10, 'sell')));
  assert.ok(results.every((r) => r.order.status === 'filled'));

  const posRows = await db.select().from(positions).where(eq(positions.accountId, accountId));
  assert.equal(posRows.length, 0, 'position fully closed');
  const closeFills = await db.select().from(fills).where(and(eq(fills.accountId, accountId), eq(fills.side, 'sell')));
  assert.equal(closeFills.length, 10);
  const closedQty = closeFills.reduce((a, f) => a + f.qty, 0);
  assert.equal(closedQty, 100);
  await assertInvariants(accountId);
});

test('parallel partial closes of 8 x 10 leave exactly 20 open and duplicate close keys fill once', async () => {
  const { userId, accountId } = await newAccount();
  await buy(userId, 'open-long-2', 100);
  const keys = Array.from({ length: 16 }, (_, i) => `partial-${i % 8}`); // every key sent twice
  await Promise.all(keys.map((k) => buy(userId, k, 10, 'sell')));
  const [pos] = await db.select().from(positions).where(eq(positions.accountId, accountId));
  assert.equal(pos.qty, 20);
  assert.equal(pos.side, 'long');
  await assertInvariants(accountId);
});

test('Kill Switch racing 15 parallel fills: nothing fills after it commits and the book ends flat', async () => {
  const { userId, accountId } = await newAccount();
  await buy(userId, 'ks-seed', 50);

  const racers = Array.from({ length: 15 }, (_, i) => buy(userId, `ks-race-${i}`, 10));
  const kill = engageKillSwitch(userId, accountId, 'stress test', {
    db,
    cacheBus: bus,
    quoteProvider,
    flattenPositions: true,
  });
  const [killResult] = await Promise.all([kill, ...racers].map((p) => p.then((v) => v, (e) => e)));
  assert.ok(!(killResult instanceof Error), `kill switch failed: ${String(killResult)}`);

  const [acct] = await db.select().from(tradingAccounts).where(eq(tradingAccounts.id, accountId));
  assert.equal(acct.killSwitchEngaged, true);

  const posRows = await db.select().from(positions).where(eq(positions.accountId, accountId));
  assert.equal(posRows.length, 0, 'flatten wins: no position survives, no fill sneaks in afterwards');
  const working = await db
    .select({ id: orders.id })
    .from(orders)
    .where(and(eq(orders.accountId, accountId), inArray(orders.status, ['pending', 'open', 'partially_filled'])));
  assert.equal(working.length, 0, 'no working orders remain');

  // A fresh order after the switch is rejected.
  const after = await buy(userId, 'ks-after', 10);
  assert.equal(after.order.status, 'rejected');
  assert.match(after.order.rejectReason ?? '', /KILL_SWITCH_ENGAGED/);
  await assertInvariants(accountId);
});

test('two Kill Switch calls racing each other both succeed and flatten once', async () => {
  const { userId, accountId } = await newAccount();
  await buy(userId, 'ks2-seed', 40);
  const opts = { db, cacheBus: bus, quoteProvider, flattenPositions: true };
  await Promise.all([
    engageKillSwitch(userId, accountId, 'a', opts),
    engageKillSwitch(userId, accountId, 'b', opts),
  ]);
  const posRows = await db.select().from(positions).where(eq(positions.accountId, accountId));
  assert.equal(posRows.length, 0);
  const flat = await db.select().from(fills).where(and(eq(fills.accountId, accountId), eq(fills.side, 'sell')));
  assert.equal(flat.length, 1, 'exactly one flatten fill');
  await assertInvariants(accountId);
});

test('starting a bot racing the Kill Switch never leaves a running bot on an engaged account', async () => {
  const { userId, accountId } = await newAccount();
  const bots = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      createBot(userId, { name: `bot-${i}`, symbol: 'AAPL', accountId, status: 'paused' }, { db }),
    ),
  );
  const starts = bots.map((b) =>
    updateBot(userId, b.id, { status: 'running' }, { db }).then(
      () => 'ok',
      (e: unknown) => (e as { code?: string }).code ?? 'ERR',
    ),
  );
  const kill = engageKillSwitch(userId, accountId, 'bot race', { db, cacheBus: bus, quoteProvider });
  await Promise.all([...starts, kill]);
  const running = await db
    .select({ id: tradingBots.id })
    .from(tradingBots)
    .where(and(eq(tradingBots.userId, userId), eq(tradingBots.status, 'running')));
  assert.equal(running.length, 0, 'kill switch leaves no running bots');
  await assertInvariants(accountId);
});
