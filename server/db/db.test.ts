import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { and, eq, sql } from 'drizzle-orm';
import {
  checkDbHealth,
  closeDb,
  createDb,
  runMigrations,
  schema,
} from './client.js';
import {
  decryptSecret,
  encryptSecret,
  hashPassword,
  hashSessionToken,
  maskSecret,
} from '../security/cryptoEnvelope.js';

const TEST_MASTER_KEY = crypto.randomBytes(32).toString('hex');

const EXPECTED_TABLES = [
  'users',
  'sessions',
  'provider_configs',
  'watchlists',
  'chart_layouts',
  'alerts',
  'alert_events',
  'strategy_scripts',
  'backtest_runs',
  'trading_accounts',
  'orders',
  'fills',
  'positions',
  'ledger_entries',
  'order_audit_logs',
  'trading_bots',
  'agent_sessions',
  'agent_audit_logs',
  'ohlcv_bars',
  'heatmap_snapshots',
  'login_attempts',
  'auth_tokens',
].sort();

test('PGlite in-memory migrations create all 22 tables and are idempotent', async () => {
  const handle = createDb({ memory: true });
  try {
    assert.equal(handle.driver, 'pglite');
    assert.equal(handle.location, 'memory://');

    await runMigrations(handle);
    // Second run must be a safe no-op
    await runMigrations(handle);

    const health = await checkDbHealth(handle);
    assert.equal(health.ok, true);
    assert.equal(health.driver, 'pglite');
    assert.equal(health.location, 'memory://');
    assert.ok(health.latencyMs >= 0);

    const res = await handle.db.execute(
      sql`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`,
    );
    const rows = (res as unknown as { rows: Array<{ table_name: string }> }).rows;
    const tableNames = rows.map((r) => r.table_name).sort();
    assert.deepEqual(tableNames, EXPECTED_TABLES);
  } finally {
    await closeDb(handle);
    const closedHealth = await handle.healthCheck();
    assert.equal(closedHealth.ok, false);
  }
});

test('Multi-tenant CRUD, unique constraints, numeric precision, transactions, and cascades', async () => {
  const handle = createDb({ memory: true });
  try {
    await runMigrations(handle);
    const { db } = handle;

    // 1. User + Session
    const passwordHash = await hashPassword('InstitutionalGrade#2026');
    const [user] = await db
      .insert(schema.users)
      .values({
        email: 'trader@tvultra.io',
        displayName: 'Quant Trader',
        passwordHash,
        role: 'admin',
      })
      .returning();

    assert.ok(user.id);
    assert.equal(user.role, 'admin');
    assert.equal(user.dailyTokenQuota, 250_000);

    // Duplicate email rejected
    await assert.rejects(() =>
      db.insert(schema.users).values({
        email: 'trader@tvultra.io',
        displayName: 'Duplicate',
        passwordHash,
      }),
    );

    const tokenHash = hashSessionToken('raw-session-token-example');
    const [session] = await db
      .insert(schema.sessions)
      .values({
        userId: user.id,
        tokenHash,
        userAgent: 'TVUltraTest/1.0',
        ipAddress: '203.0.113.10',
        expiresAt: new Date(Date.now() + 86_400_000),
      })
      .returning();
    assert.equal(session.userId, user.id);

    // 2. Provider config with AES-256-GCM encrypted envelope + unique (userId, providerId, label)
    const rawApiKey = 'sk-ant-prod-key-1234567890abcdef';
    const envelope = encryptSecret(rawApiKey, {
      masterKey: TEST_MASTER_KEY,
      aad: `${user.id}:claude`,
    });
    const [provider] = await db
      .insert(schema.providerConfigs)
      .values({
        userId: user.id,
        providerId: 'claude',
        category: 'ai',
        label: 'primary',
        encryptedSecret: envelope,
        maskedKey: maskSecret(rawApiKey),
        model: 'claude-sonnet-4-5',
        isDefault: true,
      })
      .returning();

    assert.ok(provider.encryptedSecret);
    assert.equal(
      decryptSecret(provider.encryptedSecret, {
        masterKey: TEST_MASTER_KEY,
        aad: `${user.id}:claude`,
      }),
      rawApiKey,
    );

    await assert.rejects(() =>
      db.insert(schema.providerConfigs).values({
        userId: user.id,
        providerId: 'claude',
        category: 'ai',
        label: 'primary',
      }),
    );

    // 3. Watchlist, Chart Layout, Alerts & Alert Events
    await db.insert(schema.watchlists).values({
      userId: user.id,
      name: 'Core Macro',
      symbols: ['BTCUSD', 'NVDA', 'XAUUSD'],
      isDefault: true,
    });

    await db.insert(schema.chartLayouts).values({
      userId: user.id,
      name: 'Noir Desk',
      symbol: 'BTCUSD',
      timeframe: '15m',
      chartStyle: 'candles',
      indicators: [{ id: 'ema', period: 20 }],
      drawings: [],
      appearance: { theme: 'dark' },
      isDefault: true,
    });

    const [alert] = await db
      .insert(schema.alerts)
      .values({
        userId: user.id,
        symbol: 'BTCUSD',
        kind: 'price_above',
        condition: { threshold: 100000 },
        channels: ['in_app'],
      })
      .returning();

    await db.insert(schema.alertEvents).values({
      alertId: alert.id,
      userId: user.id,
      symbol: 'BTCUSD',
      message: 'BTCUSD crossed above 100000',
      payload: { last: 100050 },
    });

    // 4. Strategy Script, Backtest Run, Trading Account, OMS Order/Fill/Position/Ledger/Audit, Bot
    const [strategy] = await db
      .insert(schema.strategyScripts)
      .values({
        userId: user.id,
        name: 'EMA Momentum',
        sourceCode: 'export function onBar() {}',
      })
      .returning();

    const [backtest] = await db
      .insert(schema.backtestRuns)
      .values({
        userId: user.id,
        strategyId: strategy.id,
        symbol: 'BTCUSD',
        timeframe: '1h',
        metrics: { sharpe: 1.92, winRate: 0.58 },
        zeroLookaheadPassed: true,
      })
      .returning();

    const [account] = await db
      .insert(schema.tradingAccounts)
      .values({
        userId: user.id,
        name: 'Institutional Paper Desk',
        mode: 'paper',
        initialBalance: 100_000,
        cashBalance: 99_487.655,
        equity: 100_000,
        buyingPower: 199_487.655,
        dailyStartEquity: 100_000,
      })
      .returning();

    assert.equal(typeof account.cashBalance, 'number');
    assert.equal(account.cashBalance, 99_487.655);

    const [order] = await db
      .insert(schema.orders)
      .values({
        accountId: account.id,
        userId: user.id,
        idempotencyKey: 'idem-order-001',
        symbol: 'BTCUSD',
        side: 'buy',
        orderType: 'market',
        qty: 0.00512345,
        filledQty: 0.00512345,
        avgFillPrice: 100_000,
        status: 'filled',
      })
      .returning();

    assert.equal(order.qty, 0.00512345);

    // Idempotency key uniqueness enforced per account
    await assert.rejects(() =>
      db.insert(schema.orders).values({
        accountId: account.id,
        userId: user.id,
        idempotencyKey: 'idem-order-001',
        symbol: 'BTCUSD',
        side: 'buy',
        orderType: 'market',
        qty: 0.01,
      }),
    );

    const [fill] = await db
      .insert(schema.fills)
      .values({
        orderId: order.id,
        accountId: account.id,
        userId: user.id,
        symbol: 'BTCUSD',
        side: 'buy',
        qty: 0.00512345,
        price: 100_000,
        commission: 0.512345,
      })
      .returning();

    await db.insert(schema.positions).values({
      accountId: account.id,
      userId: user.id,
      symbol: 'BTCUSD',
      side: 'long',
      qty: 0.00512345,
      avgEntryPrice: 100_000,
    });

    // Unique (accountId, symbol) on positions
    await assert.rejects(() =>
      db.insert(schema.positions).values({
        accountId: account.id,
        userId: user.id,
        symbol: 'BTCUSD',
        side: 'long',
        qty: 0.1,
        avgEntryPrice: 101_000,
      }),
    );

    const txGroupId = crypto.randomUUID();
    await db.insert(schema.ledgerEntries).values([
      {
        accountId: account.id,
        userId: user.id,
        txGroupId,
        orderId: order.id,
        fillId: fill.id,
        entryType: 'trade_buy',
        accountCode: 'POSITION_COST',
        debit: 512.345,
        credit: 0,
        balanceAfter: 512.345,
      },
      {
        accountId: account.id,
        userId: user.id,
        txGroupId,
        orderId: order.id,
        fillId: fill.id,
        entryType: 'trade_buy',
        accountCode: 'CASH',
        debit: 0,
        credit: 512.345,
        balanceAfter: 99_487.655,
      },
    ]);

    await db.insert(schema.orderAuditLogs).values({
      orderId: order.id,
      accountId: account.id,
      userId: user.id,
      fromStatus: 'pending',
      toStatus: 'filled',
      actor: 'paper_broker',
    });

    const [bot] = await db
      .insert(schema.tradingBots)
      .values({
        userId: user.id,
        accountId: account.id,
        strategyId: strategy.id,
        name: 'BTC Momentum Bot',
        symbol: 'BTCUSD',
        timeframe: '15m',
        status: 'running',
      })
      .returning();

    // 5. Agent sessions & audit logs
    const [agentSession] = await db
      .insert(schema.agentSessions)
      .values({
        userId: user.id,
        title: 'BTC Breakout Analysis',
        symbol: 'BTCUSD',
        timeframe: '15m',
        providerId: 'claude',
        tokensUsed: 1500,
        estimatedCostUsd: 0.012,
      })
      .returning();

    await db.insert(schema.agentAuditLogs).values({
      sessionId: agentSession.id,
      userId: user.id,
      providerId: 'claude',
      model: 'claude-sonnet-4-5',
      toolName: 'place_paper_order',
      argsSummary: { symbol: 'BTCUSD', side: 'buy' },
      resultStatus: 'ok',
      requiresConfirmation: true,
      confirmedByUser: true,
      tokensIn: 800,
      tokensOut: 700,
      latencyMs: 420,
    });

    // 6. OHLCV composite PK upsert & Heatmap Snapshot
    const ts = 1_764_600_000;
    await db.insert(schema.ohlcvBars).values({
      symbol: 'BTCUSD',
      timeframe: '15m',
      timestamp: ts,
      open: 99_500,
      high: 100_100,
      low: 99_400,
      close: 100_000,
      volume: 42.5,
      source: 'binance',
    });

    await db
      .insert(schema.ohlcvBars)
      .values({
        symbol: 'BTCUSD',
        timeframe: '15m',
        timestamp: ts,
        open: 99_500,
        high: 100_250,
        low: 99_400,
        close: 100_200,
        volume: 55.0,
        source: 'binance',
      })
      .onConflictDoUpdate({
        target: [
          schema.ohlcvBars.symbol,
          schema.ohlcvBars.timeframe,
          schema.ohlcvBars.timestamp,
        ],
        set: { high: 100_250, close: 100_200, volume: 55.0 },
      });

    const [bar] = await db
      .select()
      .from(schema.ohlcvBars)
      .where(
        and(
          eq(schema.ohlcvBars.symbol, 'BTCUSD'),
          eq(schema.ohlcvBars.timeframe, '15m'),
          eq(schema.ohlcvBars.timestamp, ts),
        ),
      );
    assert.equal(bar.close, 100_200);
    assert.equal(bar.timestamp, ts);

    await db.insert(schema.heatmapSnapshots).values({
      payload: { sectors: ['Tech', 'Crypto'] },
      feedHealth: { binance: 'live', yahoo: 'live' },
    });

    // 7. Transaction rollback test
    await assert.rejects(() =>
      db.transaction(async (tx) => {
        await tx.insert(schema.watchlists).values({
          userId: user.id,
          name: 'Should Rollback',
          symbols: ['ETHUSD'],
        });
        throw new Error('Force rollback');
      }),
    );
    const listsAfterRollback = await db
      .select()
      .from(schema.watchlists)
      .where(eq(schema.watchlists.userId, user.id));
    assert.equal(listsAfterRollback.length, 1);

    // 8. Deleting strategy sets strategyId = null on backtestRuns and tradingBots
    await db
      .delete(schema.strategyScripts)
      .where(eq(schema.strategyScripts.id, strategy.id));
    const [btAfter] = await db
      .select()
      .from(schema.backtestRuns)
      .where(eq(schema.backtestRuns.id, backtest.id));
    const [botAfter] = await db
      .select()
      .from(schema.tradingBots)
      .where(eq(schema.tradingBots.id, bot.id));
    assert.equal(btAfter.strategyId, null);
    assert.equal(botAfter.strategyId, null);

    // 9. Deleting user cascades across all tenant tables
    await db.delete(schema.users).where(eq(schema.users.id, user.id));
    const remainingOrders = await db.select().from(schema.orders);
    const remainingSessions = await db.select().from(schema.sessions);
    const remainingProviders = await db.select().from(schema.providerConfigs);
    const remainingLedger = await db.select().from(schema.ledgerEntries);
    assert.equal(remainingOrders.length, 0);
    assert.equal(remainingSessions.length, 0);
    assert.equal(remainingProviders.length, 0);
    assert.equal(remainingLedger.length, 0);
  } finally {
    await closeDb(handle);
  }
});

test('Disk-persisted PGlite retains migrated schema and data across restarts', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-ultra-pglite-'));
  try {
    const h1 = createDb({ dataDir: tmpDir });
    await runMigrations(h1);
    const pw = await hashPassword('PersistTest#123');
    await h1.db.insert(schema.users).values({
      email: 'persist@tvultra.io',
      displayName: 'Persistent User',
      passwordHash: pw,
    });
    await closeDb(h1);

    // Reopen same directory and confirm data survived
    const h2 = createDb({ dataDir: tmpDir });
    try {
      await runMigrations(h2);
      const rows = await h2.db
        .select()
        .from(schema.users)
        .where(eq(schema.users.email, 'persist@tvultra.io'));
      assert.equal(rows.length, 1);
      assert.equal(rows[0].displayName, 'Persistent User');
    } finally {
      await closeDb(h2);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createDb configures node-postgres driver with redacted location when databaseUrl is supplied', async () => {
  const handle = createDb({
    databaseUrl: 'postgresql://dbuser:supersecretpass@db.example.com:5432/tv_ultra',
  });
  try {
    assert.equal(handle.driver, 'postgres');
    assert.equal(handle.location, 'postgresql://db.example.com:5432/tv_ultra');
    assert.equal(handle.location.includes('supersecretpass'), false);
    assert.ok(handle.pool);
  } finally {
    await closeDb(handle);
  }
});
