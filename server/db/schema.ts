import crypto from 'node:crypto';
import { relations, sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type { EncryptedEnvelope } from '../security/cryptoEnvelope.js';

// ============================================================================
// PostgreSQL Enums
// ============================================================================

export const userRoleEnum = pgEnum('user_role', ['user', 'admin']);

export const providerCategoryEnum = pgEnum('provider_category', [
  'ai',
  'market_data',
  'broker',
  'webhook',
]);

export const alertKindEnum = pgEnum('alert_kind', [
  'price_above',
  'price_below',
  'volatility_cluster',
  'strategy_signal',
]);

export const tradingAccountModeEnum = pgEnum('trading_account_mode', [
  'paper',
  'live',
]);

export type UserRole = (typeof userRoleEnum.enumValues)[number];
export type ProviderCategory = (typeof providerCategoryEnum.enumValues)[number];
export type AlertKind = (typeof alertKindEnum.enumValues)[number];
export type TradingAccountMode = (typeof tradingAccountModeEnum.enumValues)[number];

const uuidId = () => crypto.randomUUID();

// ============================================================================
// 1. Identity, Auth & Encrypted Provider Credentials
// ============================================================================

export const users = pgTable(
  'users',
  {
    id: text('id').primaryKey().$defaultFn(uuidId),
    email: text('email').notNull().unique(),
    displayName: text('display_name').notNull(),
    passwordHash: text('password_hash').notNull(),
    role: userRoleEnum('role').notNull().default('user'),
    dailyTokenQuota: integer('daily_token_quota').notNull().default(250_000),
    emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true }),
    passwordChangedAt: timestamp('password_changed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('users_role_idx').on(t.role)],
);

export const sessions = pgTable(
  'sessions',
  {
    id: text('id').primaryKey().$defaultFn(uuidId),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    userAgent: text('user_agent'),
    ipAddress: text('ip_address'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    absoluteExpiresAt: timestamp('absolute_expires_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('sessions_user_id_idx').on(t.userId),
    index('sessions_expires_at_idx').on(t.expiresAt),
    // Phase 2: active-session listing + revoked-session retention sweeps
    index('sessions_user_active_created_idx')
      .on(t.userId, t.createdAt.desc())
      .where(sql`revoked_at IS NULL`),
    index('sessions_revoked_at_idx').on(t.revokedAt).where(sql`revoked_at IS NOT NULL`),
  ],
);

/** Progressive login lockout state, keyed by sha256(email|ip). */
export const loginAttempts = pgTable('login_attempts', {
  key: text('key').primaryKey(),
  failures: integer('failures').notNull().default(0),
  lockedUntil: timestamp('locked_until', { withTimezone: true }),
  lastFailureAt: timestamp('last_failure_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Single-use hashed tokens for email verification and password reset. */
export const authTokens = pgTable(
  'auth_tokens',
  {
    id: text('id').primaryKey().$defaultFn(uuidId),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('auth_tokens_user_kind_idx').on(t.userId, t.kind)],
);

export const providerConfigs = pgTable(
  'provider_configs',
  {
    id: text('id').primaryKey().$defaultFn(uuidId),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    providerId: text('provider_id').notNull(),
    category: providerCategoryEnum('category').notNull(),
    label: text('label').notNull().default('default'),
    encryptedSecret: jsonb('encrypted_secret').$type<EncryptedEnvelope | null>(),
    maskedKey: text('masked_key').notNull().default(''),
    baseUrl: text('base_url'),
    model: text('model'),
    configJson: jsonb('config_json')
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    enabled: boolean('enabled').notNull().default(true),
    isDefault: boolean('is_default').notNull().default(false),
    lastTestedAt: timestamp('last_tested_at', { withTimezone: true }),
    lastTestStatus: text('last_test_status'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('provider_configs_user_provider_label_uidx').on(
      t.userId,
      t.providerId,
      t.label,
    ),
    index('provider_configs_user_category_idx').on(t.userId, t.category),
  ],
);

// ============================================================================
// 2. Workspace Persistence: Watchlists, Chart Layouts & Alerts
// ============================================================================

export const watchlists = pgTable(
  'watchlists',
  {
    id: text('id').primaryKey().$defaultFn(uuidId),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    symbols: jsonb('symbols').$type<string[]>().notNull().default([]),
    isDefault: boolean('is_default').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('watchlists_user_id_idx').on(t.userId)],
);

export const chartLayouts = pgTable(
  'chart_layouts',
  {
    id: text('id').primaryKey().$defaultFn(uuidId),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    symbol: text('symbol').notNull().default('BTCUSD'),
    timeframe: text('timeframe').notNull().default('15m'),
    chartStyle: text('chart_style').notNull().default('candles'),
    indicators: jsonb('indicators').$type<unknown[]>().notNull().default([]),
    drawings: jsonb('drawings').$type<unknown[]>().notNull().default([]),
    appearance: jsonb('appearance')
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    isDefault: boolean('is_default').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('chart_layouts_user_id_idx').on(t.userId),
    index('chart_layouts_user_symbol_idx').on(t.userId, t.symbol),
  ],
);

export const alerts = pgTable(
  'alerts',
  {
    id: text('id').primaryKey().$defaultFn(uuidId),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    symbol: text('symbol').notNull(),
    kind: alertKindEnum('kind').notNull(),
    condition: jsonb('condition')
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    channels: jsonb('channels')
      .$type<Array<string | Record<string, unknown>>>()
      .notNull()
      .default(['in_app']),
    cooldownSeconds: integer('cooldown_seconds').notNull().default(60),
    active: boolean('active').notNull().default(true),
    lastTriggeredAt: timestamp('last_triggered_at', { withTimezone: true }),
    triggerCount: integer('trigger_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('alerts_user_id_idx').on(t.userId),
    index('alerts_active_symbol_idx').on(t.active, t.symbol),
  ],
);

export const alertEvents = pgTable(
  'alert_events',
  {
    id: text('id').primaryKey().$defaultFn(uuidId),
    alertId: text('alert_id')
      .notNull()
      .references(() => alerts.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    symbol: text('symbol').notNull(),
    message: text('message').notNull(),
    payload: jsonb('payload')
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    deliveryStatus: text('delivery_status').notNull().default('delivered'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('alert_events_alert_id_idx').on(t.alertId),
    index('alert_events_user_created_idx').on(t.userId, t.createdAt),
    // Phase 2: retention sweep (delete ... where created_at < cutoff)
    index('alert_events_created_at_idx').on(t.createdAt),
  ],
);

// ============================================================================
// 3. Strategy Scripts & Zero-Lookahead Backtest Runs
// ============================================================================

export const strategyScripts = pgTable(
  'strategy_scripts',
  {
    id: text('id').primaryKey().$defaultFn(uuidId),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    language: text('language').notNull().default('typescript'),
    sourceCode: text('source_code').notNull(),
    config: jsonb('config')
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('strategy_scripts_user_id_idx').on(t.userId)],
);

export const backtestRuns = pgTable(
  'backtest_runs',
  {
    id: text('id').primaryKey().$defaultFn(uuidId),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    strategyId: text('strategy_id').references(() => strategyScripts.id, {
      onDelete: 'set null',
    }),
    symbol: text('symbol').notNull(),
    timeframe: text('timeframe').notNull(),
    params: jsonb('params')
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    metrics: jsonb('metrics')
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    trades: jsonb('trades').$type<unknown[]>().notNull().default([]),
    equityCurve: jsonb('equity_curve').$type<unknown[]>().notNull().default([]),
    zeroLookaheadPassed: boolean('zero_lookahead_passed').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('backtest_runs_user_created_idx').on(t.userId, t.createdAt),
    index('backtest_runs_strategy_id_idx').on(t.strategyId),
  ],
);

// ============================================================================
// 4. Institutional OMS, Risk Controls, Double-Entry Ledger & Trading Bots
// ============================================================================

export const tradingAccounts = pgTable(
  'trading_accounts',
  {
    id: text('id').primaryKey().$defaultFn(uuidId),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull().default('Primary Paper Account'),
    mode: tradingAccountModeEnum('mode').notNull().default('paper'),
    brokerId: text('broker_id').notNull().default('paper_internal'),
    baseCurrency: text('base_currency').notNull().default('USD'),
    initialBalance: numeric('initial_balance', {
      precision: 20,
      scale: 8,
      mode: 'number',
    })
      .notNull()
      .default(100_000),
    cashBalance: numeric('cash_balance', {
      precision: 20,
      scale: 8,
      mode: 'number',
    })
      .notNull()
      .default(100_000),
    equity: numeric('equity', {
      precision: 20,
      scale: 8,
      mode: 'number',
    })
      .notNull()
      .default(100_000),
    buyingPower: numeric('buying_power', {
      precision: 20,
      scale: 8,
      mode: 'number',
    })
      .notNull()
      .default(100_000),
    dailyStartEquity: numeric('daily_start_equity', {
      precision: 20,
      scale: 8,
      mode: 'number',
    })
      .notNull()
      .default(100_000),
    maxPositionPct: doublePrecision('max_position_pct').notNull().default(25),
    maxDailyDrawdownPct: doublePrecision('max_daily_drawdown_pct').notNull().default(5),
    maxLeverage: doublePrecision('max_leverage').notNull().default(2),
    killSwitchEngaged: boolean('kill_switch_engaged').notNull().default(false),
    killSwitchReason: text('kill_switch_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('trading_accounts_user_id_idx').on(t.userId),
    index('trading_accounts_user_mode_idx').on(t.userId, t.mode),
  ],
);

export const orders = pgTable(
  'orders',
  {
    id: text('id').primaryKey().$defaultFn(uuidId),
    accountId: text('account_id')
      .notNull()
      .references(() => tradingAccounts.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    idempotencyKey: text('idempotency_key').notNull(),
    brokerOrderId: text('broker_order_id'),
    symbol: text('symbol').notNull(),
    side: text('side').notNull(),
    orderType: text('order_type').notNull(),
    qty: numeric('qty', { precision: 20, scale: 8, mode: 'number' }).notNull(),
    filledQty: numeric('filled_qty', { precision: 20, scale: 8, mode: 'number' })
      .notNull()
      .default(0),
    limitPrice: numeric('limit_price', { precision: 20, scale: 8, mode: 'number' }),
    stopPrice: numeric('stop_price', { precision: 20, scale: 8, mode: 'number' }),
    stopLoss: numeric('stop_loss', { precision: 20, scale: 8, mode: 'number' }),
    takeProfit: numeric('take_profit', { precision: 20, scale: 8, mode: 'number' }),
    avgFillPrice: numeric('avg_fill_price', { precision: 20, scale: 8, mode: 'number' }),
    status: text('status').notNull().default('pending'),
    parentOrderId: text('parent_order_id'),
    rejectReason: text('reject_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('orders_account_idempotency_uidx').on(t.accountId, t.idempotencyKey),
    index('orders_account_status_idx').on(t.accountId, t.status),
    index('orders_user_created_idx').on(t.userId, t.createdAt),
    index('orders_symbol_status_idx').on(t.symbol, t.status),
    // Phase 2: tick matcher scans only working orders; bracket/OCO + replay lookups by parent
    index('orders_working_symbol_idx')
      .on(t.symbol, t.createdAt, t.id)
      .where(sql`status IN ('open', 'partially_filled')`),
    index('orders_parent_idx').on(t.parentOrderId).where(sql`parent_order_id IS NOT NULL`),
    index('orders_account_created_idx').on(t.accountId, t.createdAt.desc(), t.id.desc()),
  ],
);

export const fills = pgTable(
  'fills',
  {
    id: text('id').primaryKey().$defaultFn(uuidId),
    orderId: text('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    accountId: text('account_id')
      .notNull()
      .references(() => tradingAccounts.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    symbol: text('symbol').notNull(),
    side: text('side').notNull(),
    qty: numeric('qty', { precision: 20, scale: 8, mode: 'number' }).notNull(),
    price: numeric('price', { precision: 20, scale: 8, mode: 'number' }).notNull(),
    spreadCost: numeric('spread_cost', { precision: 20, scale: 8, mode: 'number' })
      .notNull()
      .default(0),
    slippageCost: numeric('slippage_cost', { precision: 20, scale: 8, mode: 'number' })
      .notNull()
      .default(0),
    commission: numeric('commission', { precision: 20, scale: 8, mode: 'number' })
      .notNull()
      .default(0),
    realizedPnl: numeric('realized_pnl', { precision: 20, scale: 8, mode: 'number' })
      .notNull()
      .default(0),
    executedAt: timestamp('executed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('fills_order_id_idx').on(t.orderId),
    index('fills_account_executed_idx').on(t.accountId, t.executedAt),
    index('fills_user_executed_idx').on(t.userId, t.executedAt),
    // Phase 2: snapshot listing orders by (executed_at desc, id desc)
    index('fills_account_executed_id_idx').on(t.accountId, t.executedAt.desc(), t.id.desc()),
  ],
);

export const positions = pgTable(
  'positions',
  {
    id: text('id').primaryKey().$defaultFn(uuidId),
    accountId: text('account_id')
      .notNull()
      .references(() => tradingAccounts.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    symbol: text('symbol').notNull(),
    side: text('side').notNull(),
    qty: numeric('qty', { precision: 20, scale: 8, mode: 'number' }).notNull(),
    avgEntryPrice: numeric('avg_entry_price', {
      precision: 20,
      scale: 8,
      mode: 'number',
    }).notNull(),
    stopLoss: numeric('stop_loss', { precision: 20, scale: 8, mode: 'number' }),
    takeProfit: numeric('take_profit', { precision: 20, scale: 8, mode: 'number' }),
    realizedPnl: numeric('realized_pnl', { precision: 20, scale: 8, mode: 'number' })
      .notNull()
      .default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('positions_account_symbol_uidx').on(t.accountId, t.symbol),
    index('positions_user_id_idx').on(t.userId),
  ],
);

export const ledgerEntries = pgTable(
  'ledger_entries',
  {
    id: text('id').primaryKey().$defaultFn(uuidId),
    accountId: text('account_id')
      .notNull()
      .references(() => tradingAccounts.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    txGroupId: text('tx_group_id').notNull(),
    orderId: text('order_id').references(() => orders.id, { onDelete: 'set null' }),
    fillId: text('fill_id').references(() => fills.id, { onDelete: 'set null' }),
    entryType: text('entry_type').notNull(),
    accountCode: text('account_code').notNull(),
    debit: numeric('debit', { precision: 20, scale: 8, mode: 'number' })
      .notNull()
      .default(0),
    credit: numeric('credit', { precision: 20, scale: 8, mode: 'number' })
      .notNull()
      .default(0),
    balanceAfter: numeric('balance_after', {
      precision: 20,
      scale: 8,
      mode: 'number',
    }).notNull(),
    memo: text('memo'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('ledger_entries_account_created_idx').on(t.accountId, t.createdAt),
    index('ledger_entries_tx_group_idx').on(t.txGroupId),
    index('ledger_entries_user_id_idx').on(t.userId),
    // Phase 2: per-account-code running balance (sum(debit) - sum(credit)) used on every fill
    index('ledger_entries_account_code_idx').on(t.accountId, t.accountCode),
    index('ledger_entries_order_idx').on(t.orderId).where(sql`order_id IS NOT NULL`),
    index('ledger_entries_fill_idx').on(t.fillId).where(sql`fill_id IS NOT NULL`),
  ],
);

export const orderAuditLogs = pgTable(
  'order_audit_logs',
  {
    id: text('id').primaryKey().$defaultFn(uuidId),
    orderId: text('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    accountId: text('account_id')
      .notNull()
      .references(() => tradingAccounts.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    fromStatus: text('from_status'),
    toStatus: text('to_status').notNull(),
    actor: text('actor').notNull(),
    reason: text('reason'),
    metadata: jsonb('metadata')
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('order_audit_logs_order_created_idx').on(t.orderId, t.createdAt),
    index('order_audit_logs_account_idx').on(t.accountId),
  ],
);

export const tradingBots = pgTable(
  'trading_bots',
  {
    id: text('id').primaryKey().$defaultFn(uuidId),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    accountId: text('account_id')
      .notNull()
      .references(() => tradingAccounts.id, { onDelete: 'cascade' }),
    strategyId: text('strategy_id').references(() => strategyScripts.id, {
      onDelete: 'set null',
    }),
    name: text('name').notNull(),
    symbol: text('symbol').notNull(),
    timeframe: text('timeframe').notNull().default('15m'),
    status: text('status').notNull().default('paused'),
    config: jsonb('config')
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    lastEvaluatedAt: timestamp('last_evaluated_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('trading_bots_user_id_idx').on(t.userId),
    index('trading_bots_account_id_idx').on(t.accountId),
    index('trading_bots_status_idx').on(t.status),
  ],
);

// ============================================================================
// 5. AI Agent Sessions & Tool Audit Logs
// ============================================================================

export const agentSessions = pgTable(
  'agent_sessions',
  {
    id: text('id').primaryKey().$defaultFn(uuidId),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    title: text('title').notNull().default('New Trading Session'),
    symbol: text('symbol').notNull().default('BTCUSD'),
    timeframe: text('timeframe').notNull().default('15m'),
    providerId: text('provider_id').notNull().default('gemini'),
    messages: jsonb('messages').$type<unknown[]>().notNull().default([]),
    tokensUsed: integer('tokens_used').notNull().default(0),
    estimatedCostUsd: doublePrecision('estimated_cost_usd').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('agent_sessions_user_updated_idx').on(t.userId, t.updatedAt)],
);

export const agentAuditLogs = pgTable(
  'agent_audit_logs',
  {
    id: text('id').primaryKey().$defaultFn(uuidId),
    sessionId: text('session_id').references(() => agentSessions.id, {
      onDelete: 'set null',
    }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    providerId: text('provider_id').notNull(),
    model: text('model').notNull(),
    toolName: text('tool_name').notNull(),
    argsSummary: jsonb('args_summary')
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    resultStatus: text('result_status').notNull(),
    requiresConfirmation: boolean('requires_confirmation').notNull().default(false),
    confirmedByUser: boolean('confirmed_by_user').notNull().default(false),
    tokensIn: integer('tokens_in').notNull().default(0),
    tokensOut: integer('tokens_out').notNull().default(0),
    latencyMs: integer('latency_ms').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('agent_audit_logs_user_created_idx').on(t.userId, t.createdAt),
    index('agent_audit_logs_session_idx').on(t.sessionId),
    // Phase 2: per-session history listing newest first
    index('agent_audit_logs_user_session_created_idx')
      .on(t.userId, t.sessionId, t.createdAt.desc())
      .where(sql`session_id IS NOT NULL`),
  ],
);

// ============================================================================
// 6. Shared Market Data Cache: OHLCV Bars & Heatmap Snapshots
// ============================================================================

export const ohlcvBars = pgTable(
  'ohlcv_bars',
  {
    symbol: text('symbol').notNull(),
    timeframe: text('timeframe').notNull(),
    timestamp: bigint('timestamp', { mode: 'number' }).notNull(),
    open: doublePrecision('open').notNull(),
    high: doublePrecision('high').notNull(),
    low: doublePrecision('low').notNull(),
    close: doublePrecision('close').notNull(),
    volume: doublePrecision('volume').notNull(),
    source: text('source').notNull().default('live'),
  },
  (t) => [
    primaryKey({
      name: 'ohlcv_bars_pk',
      columns: [t.symbol, t.timeframe, t.timestamp],
    }),
    index('ohlcv_bars_timestamp_idx').on(t.timestamp),
    // Phase 2: timeframe-wide retention / compaction scans (series reads use the PK)
    index('ohlcv_bars_timeframe_ts_idx').on(t.timeframe, t.timestamp),
  ],
);

export const heatmapSnapshots = pgTable(
  'heatmap_snapshots',
  {
    id: text('id').primaryKey().$defaultFn(uuidId),
    capturedAt: timestamp('captured_at', { withTimezone: true }).notNull().defaultNow(),
    payload: jsonb('payload')
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    feedHealth: jsonb('feed_health')
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
  },
  (t) => [index('heatmap_snapshots_captured_at_idx').on(t.capturedAt)],
);

// ============================================================================
// Drizzle Relational Definitions
// ============================================================================

export const usersRelations = relations(users, ({ many }) => ({
  sessions: many(sessions),
  providerConfigs: many(providerConfigs),
  watchlists: many(watchlists),
  chartLayouts: many(chartLayouts),
  alerts: many(alerts),
  alertEvents: many(alertEvents),
  strategyScripts: many(strategyScripts),
  backtestRuns: many(backtestRuns),
  tradingAccounts: many(tradingAccounts),
  orders: many(orders),
  fills: many(fills),
  positions: many(positions),
  ledgerEntries: many(ledgerEntries),
  orderAuditLogs: many(orderAuditLogs),
  tradingBots: many(tradingBots),
  agentSessions: many(agentSessions),
  agentAuditLogs: many(agentAuditLogs),
}));

export const sessionsRelations = relations(sessions, ({ one }) => ({
  user: one(users, { fields: [sessions.userId], references: [users.id] }),
}));

export const providerConfigsRelations = relations(providerConfigs, ({ one }) => ({
  user: one(users, { fields: [providerConfigs.userId], references: [users.id] }),
}));

export const watchlistsRelations = relations(watchlists, ({ one }) => ({
  user: one(users, { fields: [watchlists.userId], references: [users.id] }),
}));

export const chartLayoutsRelations = relations(chartLayouts, ({ one }) => ({
  user: one(users, { fields: [chartLayouts.userId], references: [users.id] }),
}));

export const alertsRelations = relations(alerts, ({ one, many }) => ({
  user: one(users, { fields: [alerts.userId], references: [users.id] }),
  events: many(alertEvents),
}));

export const alertEventsRelations = relations(alertEvents, ({ one }) => ({
  alert: one(alerts, { fields: [alertEvents.alertId], references: [alerts.id] }),
  user: one(users, { fields: [alertEvents.userId], references: [users.id] }),
}));

export const strategyScriptsRelations = relations(strategyScripts, ({ one, many }) => ({
  user: one(users, { fields: [strategyScripts.userId], references: [users.id] }),
  backtestRuns: many(backtestRuns),
  tradingBots: many(tradingBots),
}));

export const backtestRunsRelations = relations(backtestRuns, ({ one }) => ({
  user: one(users, { fields: [backtestRuns.userId], references: [users.id] }),
  strategy: one(strategyScripts, {
    fields: [backtestRuns.strategyId],
    references: [strategyScripts.id],
  }),
}));

export const tradingAccountsRelations = relations(tradingAccounts, ({ one, many }) => ({
  user: one(users, { fields: [tradingAccounts.userId], references: [users.id] }),
  orders: many(orders),
  fills: many(fills),
  positions: many(positions),
  ledgerEntries: many(ledgerEntries),
  orderAuditLogs: many(orderAuditLogs),
  tradingBots: many(tradingBots),
}));

export const ordersRelations = relations(orders, ({ one, many }) => ({
  account: one(tradingAccounts, {
    fields: [orders.accountId],
    references: [tradingAccounts.id],
  }),
  user: one(users, { fields: [orders.userId], references: [users.id] }),
  fills: many(fills),
  auditLogs: many(orderAuditLogs),
  ledgerEntries: many(ledgerEntries),
}));

export const fillsRelations = relations(fills, ({ one, many }) => ({
  order: one(orders, { fields: [fills.orderId], references: [orders.id] }),
  account: one(tradingAccounts, {
    fields: [fills.accountId],
    references: [tradingAccounts.id],
  }),
  user: one(users, { fields: [fills.userId], references: [users.id] }),
  ledgerEntries: many(ledgerEntries),
}));

export const positionsRelations = relations(positions, ({ one }) => ({
  account: one(tradingAccounts, {
    fields: [positions.accountId],
    references: [tradingAccounts.id],
  }),
  user: one(users, { fields: [positions.userId], references: [users.id] }),
}));

export const ledgerEntriesRelations = relations(ledgerEntries, ({ one }) => ({
  account: one(tradingAccounts, {
    fields: [ledgerEntries.accountId],
    references: [tradingAccounts.id],
  }),
  user: one(users, { fields: [ledgerEntries.userId], references: [users.id] }),
  order: one(orders, { fields: [ledgerEntries.orderId], references: [orders.id] }),
  fill: one(fills, { fields: [ledgerEntries.fillId], references: [fills.id] }),
}));

export const orderAuditLogsRelations = relations(orderAuditLogs, ({ one }) => ({
  order: one(orders, { fields: [orderAuditLogs.orderId], references: [orders.id] }),
  account: one(tradingAccounts, {
    fields: [orderAuditLogs.accountId],
    references: [tradingAccounts.id],
  }),
  user: one(users, { fields: [orderAuditLogs.userId], references: [users.id] }),
}));

export const tradingBotsRelations = relations(tradingBots, ({ one }) => ({
  user: one(users, { fields: [tradingBots.userId], references: [users.id] }),
  account: one(tradingAccounts, {
    fields: [tradingBots.accountId],
    references: [tradingAccounts.id],
  }),
  strategy: one(strategyScripts, {
    fields: [tradingBots.strategyId],
    references: [strategyScripts.id],
  }),
}));

export const agentSessionsRelations = relations(agentSessions, ({ one, many }) => ({
  user: one(users, { fields: [agentSessions.userId], references: [users.id] }),
  auditLogs: many(agentAuditLogs),
}));

export const agentAuditLogsRelations = relations(agentAuditLogs, ({ one }) => ({
  session: one(agentSessions, {
    fields: [agentAuditLogs.sessionId],
    references: [agentSessions.id],
  }),
  user: one(users, { fields: [agentAuditLogs.userId], references: [users.id] }),
}));

// ============================================================================
// Inferred Entity Types
// ============================================================================

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type Session = typeof sessions.$inferSelect;
export type NewSession = typeof sessions.$inferInsert;
export type ProviderConfig = typeof providerConfigs.$inferSelect;
export type NewProviderConfig = typeof providerConfigs.$inferInsert;
export type Watchlist = typeof watchlists.$inferSelect;
export type NewWatchlist = typeof watchlists.$inferInsert;
export type ChartLayout = typeof chartLayouts.$inferSelect;
export type NewChartLayout = typeof chartLayouts.$inferInsert;
export type Alert = typeof alerts.$inferSelect;
export type NewAlert = typeof alerts.$inferInsert;
export type AlertEvent = typeof alertEvents.$inferSelect;
export type NewAlertEvent = typeof alertEvents.$inferInsert;
export type StrategyScript = typeof strategyScripts.$inferSelect;
export type NewStrategyScript = typeof strategyScripts.$inferInsert;
export type BacktestRun = typeof backtestRuns.$inferSelect;
export type NewBacktestRun = typeof backtestRuns.$inferInsert;
export type TradingAccount = typeof tradingAccounts.$inferSelect;
export type NewTradingAccount = typeof tradingAccounts.$inferInsert;
export type Order = typeof orders.$inferSelect;
export type NewOrder = typeof orders.$inferInsert;
export type Fill = typeof fills.$inferSelect;
export type NewFill = typeof fills.$inferInsert;
export type Position = typeof positions.$inferSelect;
export type NewPosition = typeof positions.$inferInsert;
export type LedgerEntry = typeof ledgerEntries.$inferSelect;
export type NewLedgerEntry = typeof ledgerEntries.$inferInsert;
export type OrderAuditLog = typeof orderAuditLogs.$inferSelect;
export type NewOrderAuditLog = typeof orderAuditLogs.$inferInsert;
export type TradingBot = typeof tradingBots.$inferSelect;
export type NewTradingBot = typeof tradingBots.$inferInsert;
export type AgentSession = typeof agentSessions.$inferSelect;
export type NewAgentSession = typeof agentSessions.$inferInsert;
export type AgentAuditLog = typeof agentAuditLogs.$inferSelect;
export type NewAgentAuditLog = typeof agentAuditLogs.$inferInsert;
export type OhlcvBarRow = typeof ohlcvBars.$inferSelect;
export type NewOhlcvBarRow = typeof ohlcvBars.$inferInsert;
export type HeatmapSnapshot = typeof heatmapSnapshots.$inferSelect;
export type NewHeatmapSnapshot = typeof heatmapSnapshots.$inferInsert;
