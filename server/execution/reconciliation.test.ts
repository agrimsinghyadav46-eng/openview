import assert from 'node:assert/strict';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { createCacheBus } from '../cache/redisBus.js';
import { createDb, runMigrations } from '../db/client.js';
import { fills, ledgerEntries, orderAuditLogs, orders, positions, tradingAccounts } from '../db/schema.js';
import { registerUser } from '../services/authService.js';
import { ReconciliationWorker } from '../workers/reconciliationWorker.js';
import type {
  BrokerAdapter,
  BrokerAdapterFactory,
  BrokerOrderStatusReport,
} from './brokerAdapters.js';
import { reconcileBrokerOrders, toUnits } from './executionService.js';

function makeFactory(reports: Map<string, BrokerOrderStatusReport | null>, calls: string[]): BrokerAdapterFactory {
  return (input) => {
    calls.push(input.brokerId);
    const adapter: BrokerAdapter = {
      brokerId: input.brokerId,
      mode: input.mode,
      assertConfigured: async () => {},
      submitOrder: async () => {
        throw new Error('reconciliation must never submit orders');
      },
      cancelOrder: async () => {
        throw new Error('reconciliation must never cancel orders');
      },
      getOrderStatus: async (ctx) => reports.get(ctx.brokerOrderId) ?? null,
      healthCheck: async () => ({ ok: true, brokerId: input.brokerId, mode: input.mode, configured: true, latencyMs: 0 }),
    };
    return adapter;
  };
}

const report = (
  state: BrokerOrderStatusReport['state'],
  filledQty: number,
  avgFillPrice: number | null,
): BrokerOrderStatusReport => ({ state, filledQty, avgFillPrice, commission: 0, message: `venue ${state}` });

test('reconciliation syncs partial fills, broker cancels and rejects with a balanced ledger; paper untouched', async () => {
  const dbHandle = createDb({ memory: true });
  await runMigrations(dbHandle);
  const cacheBus = createCacheBus({ mode: 'memory' });
  const db = dbHandle.db;
  try {
    const { user } = await registerUser(
      { email: 'recon@tvultra.test', password: 'StrongPassword!123', displayName: 'Recon' },
      db,
    );
    const [live] = await db
      .insert(tradingAccounts)
      .values({ userId: user.id, name: 'Alpaca live', mode: 'live', brokerId: 'alpaca' })
      .returning();
    const [paper] = await db.select().from(tradingAccounts).where(eq(tradingAccounts.userId, user.id)).limit(1);
    assert.notEqual(paper.id, live.id);

    const mk = (accountId: string, key: string, brokerOrderId: string, status: string, qty = 10) =>
      db
        .insert(orders)
        .values({ accountId, userId: user.id, idempotencyKey: key, brokerOrderId, symbol: 'AAPL', side: 'buy', orderType: 'limit', qty, limitPrice: 105, status })
        .returning()
        .then((r) => r[0]);
    const o1 = await mk(live.id, 'k1', 'B1', 'pending');
    const o2 = await mk(live.id, 'k2', 'B2', 'open');
    const o3 = await mk(live.id, 'k3', 'B3', 'open');
    const o4 = await mk(live.id, 'k4', 'B4', 'open');
    const paperOrder = await mk(paper.id, 'k5', 'P1', 'open');

    const reports = new Map<string, BrokerOrderStatusReport | null>([
      ['B1', report('partially_filled', 4, 100)],
      ['B2', report('cancelled', 2, 100)],
      ['B3', report('rejected', 0, null)],
      ['B4', null],
      ['P1', report('filled', 10, 100)],
    ]);
    const calls: string[] = [];
    const opts = { db, cacheBus, brokerAdapterFactory: makeFactory(reports, calls) };

    const r1 = await reconcileBrokerOrders(opts);
    assert.deepEqual(r1.errors, []);
    assert.equal(r1.fillsApplied, 2);
    assert.equal(r1.cancelled, 1);
    assert.equal(r1.rejected, 1);
    assert.equal(r1.unknownAtBroker, 1);
    assert.ok(!calls.includes('paper'));

    const get = async (id: string) => (await db.select().from(orders).where(eq(orders.id, id)))[0];
    const a1 = await get(o1.id);
    assert.equal(a1.status, 'partially_filled');
    assert.equal(a1.filledQty, 4);
    assert.equal(a1.avgFillPrice, 100);
    const a2 = await get(o2.id);
    assert.equal(a2.status, 'cancelled');
    assert.equal(a2.filledQty, 2);
    assert.equal((await get(o3.id)).status, 'rejected');
    assert.match((await get(o3.id)).rejectReason ?? '', /BROKER_REJECTED/);
    assert.equal((await get(o4.id)).status, 'open', 'unknown-at-broker orders are left untouched');
    assert.equal((await get(paperOrder.id)).status, 'open', 'paper accounts are never reconciled');

    // Idempotent: unchanged venue state changes nothing
    const r2 = await reconcileBrokerOrders(opts);
    assert.equal(r2.fillsApplied + r2.cancelled + r2.rejected + r2.opened, 0);

    // Venue completes the remaining 6 units; fill price is derived from the venue's cumulative average
    reports.set('B1', report('filled', 10, 101));
    const r3 = await reconcileBrokerOrders(opts);
    assert.equal(r3.fillsApplied, 1);
    const f1 = await get(o1.id);
    assert.equal(f1.status, 'filled');
    assert.equal(f1.filledQty, 10);
    assert.equal(f1.avgFillPrice, 101);

    const pos = await db.select().from(positions).where(eq(positions.accountId, live.id));
    assert.equal(pos.length, 1);
    assert.equal(pos[0].qty, 12, '10 from order 1 + 2 from the order cancelled after a partial fill');
    const fillRows = await db.select().from(fills).where(eq(fills.accountId, live.id));
    assert.equal(fillRows.length, 3);

    // Ledger stays balanced per transaction group and in total
    const entries = await db.select().from(ledgerEntries).where(eq(ledgerEntries.accountId, live.id));
    const byGroup = new Map<string, bigint>();
    for (const e of entries) {
      byGroup.set(e.txGroupId, (byGroup.get(e.txGroupId) ?? 0n) + toUnits(e.debit) - toUnits(e.credit));
    }
    assert.ok(byGroup.size >= 3);
    for (const [g, net] of byGroup) assert.equal(net, 0n, `unbalanced group ${g}`);

    // Audit trail by actor "reconciliation"
    const audits = await db.select().from(orderAuditLogs).where(eq(orderAuditLogs.accountId, live.id));
    const recon = audits.filter((a) => a.actor === 'reconciliation');
    assert.ok(recon.length >= 5);
    assert.ok(recon.some((a) => a.toStatus === 'cancelled'));
    assert.ok(recon.some((a) => a.toStatus === 'rejected'));
    assert.equal((await db.select().from(orderAuditLogs).where(eq(orderAuditLogs.accountId, paper.id))).length, 0);

    // Worker wraps the same pass and records health
    const worker = new ReconciliationWorker({ db, cacheBus, intervalMs: 0, brokerAdapterFactory: opts.brokerAdapterFactory });
    await worker.start();
    const swept = await worker.sweep();
    assert.equal(swept.fillsApplied, 0);
    assert.equal(worker.getHealth().sweepsCompleted, 1);
    await worker.stop();
  } finally {
    await cacheBus.close();
    await dbHandle.close();
  }
});
