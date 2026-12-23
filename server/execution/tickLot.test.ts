import assert from 'node:assert/strict';
import test from 'node:test';
import { createCacheBus } from '../cache/redisBus.js';
import { createDb, runMigrations } from '../db/client.js';
import { getInstrumentSpec } from '../market/catalog.js';
import { registerUser } from '../services/authService.js';
import { getAccountSnapshot, submitOrder } from './executionService.js';
import { evaluatePreTradeRisk, normalizeOrderToInstrument } from './riskEngine.js';

test('normalizeOrderToInstrument rounds prices to tick and rejects off-lot quantities', () => {
  const btc = getInstrumentSpec('BTCUSDT')!;
  assert.equal(btc.lotSize, 0.0001);

  const ok = normalizeOrderToInstrument(btc, { qty: 0.0003, limitPrice: 50_000.126 });
  assert.ok(ok.ok);
  if (ok.ok) {
    assert.equal(ok.limitPrice, 50_000.13);
    assert.equal(ok.notes.length, 1);
    assert.match(ok.notes[0], /rounded to 50000\.13/);
  }

  const off = normalizeOrderToInstrument(btc, { qty: 0.00015 });
  assert.ok(!off.ok);
  if (!off.ok) {
    assert.equal(off.code, 'INVALID_LOT_SIZE');
    assert.match(off.reason, /Nearest valid quantity: 0\.0001/);
  }

  const tiny = normalizeOrderToInstrument(btc, { qty: 0.00001 });
  assert.ok(!tiny.ok);

  const fx = getInstrumentSpec('EURUSD')!;
  assert.ok(normalizeOrderToInstrument(fx, { qty: 5000 }).ok);
  assert.ok(!normalizeOrderToInstrument(fx, { qty: 1500 }).ok);

  // Unknown instrument passes through unchanged
  const unknown = normalizeOrderToInstrument(undefined, { qty: 1.5, limitPrice: 1.234567 });
  assert.ok(unknown.ok && unknown.limitPrice === 1.234567 && unknown.qty === 1.5);
});

test('evaluatePreTradeRisk rejects off-grid orders when instrument rules are supplied', () => {
  const account = {
    killSwitchEngaged: false,
    equity: 1_000_000,
    dailyStartEquity: 1_000_000,
    maxPositionPct: 100,
    maxDailyDrawdownPct: 50,
    maxLeverage: 10,
  };
  const spec = getInstrumentSpec('AAPL')!;
  const bad = evaluatePreTradeRisk(account, [], { symbol: 'AAPL', side: 'buy', qty: 1.5 }, 100, spec);
  assert.equal(bad.allowed, false);
  assert.equal(bad.code, 'INVALID_LOT_SIZE');
  const badTick = evaluatePreTradeRisk(account, [], { symbol: 'AAPL', side: 'buy', qty: 2, limitPrice: 100.005 }, 100, spec);
  assert.equal(badTick.code, 'INVALID_TICK_SIZE');
  assert.equal(evaluatePreTradeRisk(account, [], { symbol: 'AAPL', side: 'buy', qty: 2, limitPrice: 100.01 }, 100, spec).allowed, true);
});

test('submitOrder rejects off-lot quantity with a clear message and rounds limit prices to the tick', async () => {
  const dbHandle = createDb({ memory: true });
  await runMigrations(dbHandle);
  const cacheBus = createCacheBus({ mode: 'memory' });
  try {
    const { user } = await registerUser(
      { email: 'ticklot@tvultra.test', password: 'StrongPassword!123', displayName: 'Tick Lot' },
      dbHandle.db,
    );
    const opts = { db: dbHandle.db, cacheBus };

    const bad = await submitOrder(
      user.id,
      { idempotencyKey: 'lot-1', symbol: 'AAPL', side: 'buy', orderType: 'market', qty: 1.5, referencePrice: 100 },
      opts,
    );
    assert.equal(bad.order.status, 'rejected');
    assert.match(bad.order.rejectReason ?? '', /INVALID_LOT_SIZE.*multiple of lot size 1/);
    assert.equal(bad.fills.length, 0);

    const good = await submitOrder(
      user.id,
      { idempotencyKey: 'tick-1', symbol: 'AAPL', side: 'buy', orderType: 'limit', qty: 2, limitPrice: 50.004, referencePrice: 100 },
      opts,
    );
    assert.equal(good.order.limitPrice, 50);
    const snap = await getAccountSnapshot(user.id, undefined, opts);
    assert.equal(snap.positions.length, 0);
  } finally {
    await cacheBus.close();
    await dbHandle.close();
  }
});
