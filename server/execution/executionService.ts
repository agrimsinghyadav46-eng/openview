import { recordOrderTransition } from '../observability/metrics.js';
import crypto from 'node:crypto';
import { and, asc, desc, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm';
import {
  BROKER_IDS,
  ORDER_SIDES,
  ORDER_TYPES,
  TRADING_BOT_STATUSES,
  WORKING_ORDER_STATUSES,
  userNotificationsChannel,
  type BracketRole,
  type BrokerId,
  type BrokerMode,
  type BrokerModeUpdate,
  type CreateTradingBotRequest,
  type ExecutionAccountSnapshot,
  type ExecutionNotificationEvent,
  type FillDto,
  type LedgerEntryDto,
  type OrderActor,
  type OrderAuditLogDto,
  type OrderDto,
  type OrderSide,
  type OrderStatus,
  type OrderSubmitRequest,
  type OrderType,
  type PositionDto,
  type PositionSide,
  type RiskLimitsUpdate,
  type SubmitOrderResult,
  type TradingAccountDto,
  type TradingBotDto,
  type TradingBotStatus,
  type UpdateTradingBotRequest,
} from '../../shared/executionTypes.js';
import {
  QUOTE_CACHE_PREFIX,
  STALE_UNAVAILABLE_MS,
  type CanonicalTick,
} from '../../shared/marketDataTypes.js';
import { getCacheBus, type CacheBus } from '../cache/redisBus.js';
import { getDb, type AppDb, type AppTx } from '../db/client.js';
import {
  fills,
  ledgerEntries,
  orderAuditLogs,
  orders,
  positions,
  tradingAccounts,
  tradingBots,
  type Fill,
  type LedgerEntry,
  type Order,
  type OrderAuditLog,
  type Position,
  type TradingAccount,
  type TradingBot,
} from '../db/schema.js';
import { getInstrumentSpec, normalizeSymbol } from '../market/catalog.js';
import type { DnsLookupFn } from '../security/ssrf.js';
import {
  ExecutionError,
  createBrokerAdapter,
  isInternalPaperVenue,
  toVenueClientOrderId,
  type BrokerAdapter,
  type BrokerAdapterFactory,
  type BrokerFillReport,
  type BrokerOrderContext,
  type BrokerQuote,
  type BrokerSubmitResult,
  type FetchLike,
} from './brokerAdapters.js';
import {
  calculateExecutionPricing,
  computeDailyDrawdownPct,
  evaluatePreTradeRisk,
  isOrderTriggered,
  normalizeOrderToInstrument,
  sideSign,
  type ExecutionAssetClass,
  type RiskPositionState,
} from './riskEngine.js';

export { ExecutionError };

// ============================================================================
// Options & shared helpers
// ============================================================================

export type QuoteProvider = (symbol: string) => Promise<BrokerQuote | null>;

export interface ExecutionOptions {
  db?: AppDb;
  cacheBus?: CacheBus;
  actor?: OrderActor;
  /** Override live quote resolution (defaults to CacheBus `quote:<SYMBOL>` written by MarketFeedHub). */
  quoteProvider?: QuoteProvider;
  brokerAdapterFactory?: BrokerAdapterFactory;
  fetchFn?: FetchLike;
  dnsLookup?: DnsLookupFn;
}

export interface KillSwitchOptions extends ExecutionOptions {
  flattenPositions?: boolean;
  /** Fallback mark prices used for flattening when no live quote is available. */
  latestPrices?: Record<string, number>;
}

type Executor = AppDb | AppTx;

const EPS = 1e-9;
const UNITS_PER = 100_000_000n;
const DEFAULT_INITIAL_BALANCE = 100_000;
const SNAPSHOT_LIMIT = 200;
const PAPER_BROKER_DB_IDS = ['paper', 'paper_internal'];

export const LEDGER_CODES = {
  cash: 'CASH',
  ownerEquity: 'OWNER_EQUITY',
  realizedPnl: 'REALIZED_PNL',
  commission: 'COMMISSION_EXPENSE',
  position: (symbol: string) => `POSITION:${symbol}`,
} as const;

function round8(n: number): number {
  return Math.round(n * 1e8) / 1e8;
}

function nowDate(): Date {
  return new Date();
}

/** Converts a JS number to exact 1e-8 fixed-point units (BigInt) via correctly-rounded decimal. */
export function toUnits(n: number): bigint {
  if (!Number.isFinite(n)) {
    throw new ExecutionError('Non-finite monetary amount.', 500, 'INTERNAL_ERROR');
  }
  return parseDecimalUnits(n.toFixed(8));
}

export function parseDecimalUnits(raw: string | number | null | undefined): bigint {
  if (raw === null || raw === undefined) return 0n;
  const str = typeof raw === 'number' ? raw.toFixed(8) : String(raw).trim();
  if (!str) return 0n;
  const neg = str.startsWith('-');
  const body = neg || str.startsWith('+') ? str.slice(1) : str;
  const [intPart = '0', fracPart = ''] = body.split('.');
  const units = BigInt(intPart || '0') * UNITS_PER + BigInt((fracPart + '00000000').slice(0, 8));
  return neg ? -units : units;
}

export function fromUnits(u: bigint): number {
  return Number(u) / 1e8;
}

function iso(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null;
}

function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function isWorkingStatus(status: string): boolean {
  return (WORKING_ORDER_STATUSES as readonly string[]).includes(status);
}

export function normalizeBrokerId(raw: string | null | undefined): BrokerId {
  const v = (raw ?? '').trim().toLowerCase();
  return v === 'alpaca' || v === 'ibkr' || v === 'binance' ? v : 'paper';
}

export function canonicalExecutionSymbol(raw: string): string {
  if (typeof raw !== 'string') {
    throw new ExecutionError('symbol is required.', 400, 'VALIDATION_ERROR');
  }
  const canonical = normalizeSymbol(raw) ?? raw.trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9.:/_-]{0,31}$/.test(canonical)) {
    throw new ExecutionError(`Invalid symbol "${raw}".`, 400, 'VALIDATION_ERROR');
  }
  return canonical;
}

export function assetClassForSymbol(symbol: string): ExecutionAssetClass {
  return (getInstrumentSpec(symbol)?.assetClass ?? 'stocks') as ExecutionAssetClass;
}

function bracketRoleOf(o: Pick<Order, 'parentOrderId' | 'idempotencyKey' | 'stopLoss' | 'takeProfit'>): BracketRole | null {
  if (o.parentOrderId) {
    if (o.idempotencyKey.endsWith(':sl')) return 'stop_loss';
    if (o.idempotencyKey.endsWith(':tp')) return 'take_profit';
    return null;
  }
  return o.stopLoss != null || o.takeProfit != null ? 'entry' : null;
}

function signedPositionQty(p: Pick<Position, 'side' | 'qty'>): number {
  return p.side === 'short' ? -Math.abs(p.qty) : Math.abs(p.qty);
}

// ============================================================================
// DTO mappers
// ============================================================================

interface AccountMetrics {
  equity: number;
  grossExposure: number;
  unrealizedPnl: number;
}

function computeMetrics(
  cash: number,
  posRows: readonly Position[],
  marks: ReadonlyMap<string, number>,
): AccountMetrics {
  let equity = cash;
  let gross = 0;
  let unrealized = 0;
  for (const p of posRows) {
    const mark = marks.get(p.symbol) ?? p.avgEntryPrice;
    const signed = signedPositionQty(p);
    equity += signed * mark;
    gross += Math.abs(p.qty) * mark;
    unrealized += signed * (mark - p.avgEntryPrice);
  }
  return { equity: round8(equity), grossExposure: round8(gross), unrealizedPnl: round8(unrealized) };
}

export function toAccountDto(
  row: TradingAccount,
  metrics?: AccountMetrics,
  realizedPnl = 0,
): TradingAccountDto {
  const equity = metrics?.equity ?? row.equity;
  const gross = metrics?.grossExposure ?? 0;
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    mode: row.mode as BrokerMode,
    brokerId: normalizeBrokerId(row.brokerId),
    baseCurrency: row.baseCurrency,
    initialBalance: row.initialBalance,
    cashBalance: row.cashBalance,
    equity,
    buyingPower: metrics ? round8(Math.max(0, row.maxLeverage * equity - gross)) : row.buyingPower,
    dailyStartEquity: row.dailyStartEquity,
    dailyDrawdownPct: round8(computeDailyDrawdownPct(equity, row.dailyStartEquity)),
    realizedPnl: round8(realizedPnl),
    unrealizedPnl: metrics?.unrealizedPnl ?? 0,
    grossExposure: gross,
    maxPositionPct: row.maxPositionPct,
    maxDailyDrawdownPct: row.maxDailyDrawdownPct,
    maxLeverage: row.maxLeverage,
    killSwitchEngaged: row.killSwitchEngaged,
    killSwitchReason: row.killSwitchReason ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toOrderDto(o: Order): OrderDto {
  return {
    id: o.id,
    accountId: o.accountId,
    userId: o.userId,
    idempotencyKey: o.idempotencyKey,
    brokerOrderId: o.brokerOrderId ?? null,
    symbol: o.symbol,
    side: o.side as OrderSide,
    orderType: o.orderType as OrderType,
    qty: o.qty,
    filledQty: o.filledQty,
    limitPrice: o.limitPrice ?? null,
    stopPrice: o.stopPrice ?? null,
    stopLoss: o.stopLoss ?? null,
    takeProfit: o.takeProfit ?? null,
    avgFillPrice: o.avgFillPrice ?? null,
    status: o.status as OrderStatus,
    parentOrderId: o.parentOrderId ?? null,
    bracketRole: bracketRoleOf(o),
    rejectReason: o.rejectReason ?? null,
    createdAt: o.createdAt.toISOString(),
    updatedAt: o.updatedAt.toISOString(),
  };
}

export function toFillDto(f: Fill): FillDto {
  return {
    id: f.id,
    orderId: f.orderId,
    accountId: f.accountId,
    userId: f.userId,
    symbol: f.symbol,
    side: f.side as OrderSide,
    qty: f.qty,
    price: f.price,
    spreadCost: f.spreadCost,
    slippageCost: f.slippageCost,
    commission: f.commission,
    realizedPnl: f.realizedPnl,
    executedAt: f.executedAt.toISOString(),
  };
}

export function toPositionDto(p: Position, mark?: number): PositionDto {
  const markPrice = mark && mark > 0 ? mark : p.avgEntryPrice;
  const signed = signedPositionQty(p);
  const unrealized = signed * (markPrice - p.avgEntryPrice);
  const basis = Math.abs(p.qty) * p.avgEntryPrice;
  return {
    id: p.id,
    accountId: p.accountId,
    userId: p.userId,
    symbol: p.symbol,
    side: p.side as PositionSide,
    qty: p.qty,
    avgEntryPrice: p.avgEntryPrice,
    markPrice: round8(markPrice),
    marketValue: round8(signed * markPrice),
    unrealizedPnl: round8(unrealized),
    unrealizedPnlPct: basis > 0 ? round8((unrealized / basis) * 100) : 0,
    stopLoss: p.stopLoss ?? null,
    takeProfit: p.takeProfit ?? null,
    realizedPnl: p.realizedPnl,
    updatedAt: p.updatedAt.toISOString(),
  };
}

export function toLedgerDto(e: LedgerEntry): LedgerEntryDto {
  return {
    id: e.id,
    accountId: e.accountId,
    userId: e.userId,
    txGroupId: e.txGroupId,
    orderId: e.orderId ?? null,
    fillId: e.fillId ?? null,
    entryType: e.entryType,
    accountCode: e.accountCode,
    debit: e.debit,
    credit: e.credit,
    balanceAfter: e.balanceAfter,
    memo: e.memo ?? null,
    createdAt: e.createdAt.toISOString(),
  };
}

export function toAuditDto(a: OrderAuditLog): OrderAuditLogDto {
  return {
    id: a.id,
    orderId: a.orderId,
    accountId: a.accountId,
    userId: a.userId,
    fromStatus: a.fromStatus ?? null,
    toStatus: a.toStatus,
    actor: a.actor,
    reason: a.reason ?? null,
    metadata: (a.metadata ?? {}) as Record<string, unknown>,
    createdAt: a.createdAt.toISOString(),
  };
}

export function toBotDto(b: TradingBot): TradingBotDto {
  return {
    id: b.id,
    userId: b.userId,
    accountId: b.accountId,
    strategyId: b.strategyId ?? null,
    name: b.name,
    symbol: b.symbol,
    timeframe: b.timeframe,
    status: b.status,
    config: (b.config ?? {}) as Record<string, unknown>,
    lastEvaluatedAt: iso(b.lastEvaluatedAt),
    createdAt: b.createdAt.toISOString(),
    updatedAt: b.updatedAt.toISOString(),
  };
}

// ============================================================================
// Quotes / marks
// ============================================================================

async function readCachedQuote(bus: CacheBus, symbol: string): Promise<BrokerQuote | null> {
  try {
    const tick = await bus.getJson<CanonicalTick>(`${QUOTE_CACHE_PREFIX}${symbol}`);
    if (!tick || !(typeof tick.price === 'number' && tick.price > 0)) return null;
    if (tick.feedStatus === 'unavailable') return null;
    const receivedAt = Number.isFinite(tick.receivedAt) ? tick.receivedAt : tick.timestamp;
    if (!Number.isFinite(receivedAt) || Date.now() - receivedAt > STALE_UNAVAILABLE_MS) return null;
    return {
      price: tick.price,
      ...(tick.bid && tick.bid > 0 ? { bid: tick.bid } : {}),
      ...(tick.ask && tick.ask > 0 ? { ask: tick.ask } : {}),
    };
  } catch {
    return null;
  }
}

function makeQuoteProvider(opts: ExecutionOptions, bus: CacheBus): QuoteProvider {
  return opts.quoteProvider ?? ((symbol) => readCachedQuote(bus, symbol));
}

async function resolveQuotes(
  qp: QuoteProvider,
  symbols: Iterable<string>,
): Promise<Map<string, BrokerQuote>> {
  const unique = Array.from(new Set(symbols));
  const out = new Map<string, BrokerQuote>();
  const results = await Promise.all(unique.map(async (s) => [s, await qp(s).catch(() => null)] as const));
  for (const [s, q] of results) {
    if (q && q.price > 0) out.set(s, q);
  }
  return out;
}

function quotesToMarks(quotes: ReadonlyMap<string, BrokerQuote>): Map<string, number> {
  const marks = new Map<string, number>();
  for (const [s, q] of quotes) marks.set(s, q.price);
  return marks;
}

// ============================================================================
// Persistence helpers (all run inside a caller-provided transaction)
// ============================================================================

async function selectAccount(
  exec: Executor,
  userId: string,
  accountId: string | undefined | null,
  lock: boolean,
): Promise<TradingAccount> {
  const where = accountId
    ? and(eq(tradingAccounts.id, accountId), eq(tradingAccounts.userId, userId))
    : eq(tradingAccounts.userId, userId);
  const base = exec
    .select()
    .from(tradingAccounts)
    .where(where)
    .orderBy(asc(tradingAccounts.createdAt), asc(tradingAccounts.id))
    .limit(1);
  const rows = lock ? await base.for('update') : await base;
  const row = rows[0];
  if (!row) {
    throw new ExecutionError('Trading account not found.', 404, 'NOT_FOUND');
  }
  return row;
}

async function insertAudit(
  tx: Executor,
  order: Pick<Order, 'id' | 'accountId' | 'userId'>,
  fromStatus: string | null,
  toStatus: string,
  actor: OrderActor | string,
  reason: string | null,
  metadata: Record<string, unknown> = {},
): Promise<void> {
  recordOrderTransition(fromStatus, toStatus);
  await tx.insert(orderAuditLogs).values({
    orderId: order.id,
    accountId: order.accountId,
    userId: order.userId,
    fromStatus,
    toStatus,
    actor,
    reason: reason ? reason.slice(0, 1000) : null,
    metadata,
  });
}

interface LedgerLeg {
  accountCode: string;
  /** Debit-positive signed amount in 1e-8 units. */
  amount: bigint;
}

async function codeBalanceUnits(tx: Executor, accountId: string, accountCode: string): Promise<bigint> {
  const [row] = await tx
    .select({
      bal: sql<string>`coalesce(sum(${ledgerEntries.debit}) - sum(${ledgerEntries.credit}), 0)::text`,
    })
    .from(ledgerEntries)
    .where(and(eq(ledgerEntries.accountId, accountId), eq(ledgerEntries.accountCode, accountCode)));
  return parseDecimalUnits(row?.bal ?? '0');
}

async function ensureOpeningDepositSeed(
  tx: Executor,
  accountId: string,
  userId: string,
): Promise<void> {
  const [existingEntry] = await tx
    .select({ id: ledgerEntries.id })
    .from(ledgerEntries)
    .where(eq(ledgerEntries.accountId, accountId))
    .limit(1);
  if (existingEntry) return;
  const [acct] = await tx
    .select({ initialBalance: tradingAccounts.initialBalance })
    .from(tradingAccounts)
    .where(eq(tradingAccounts.id, accountId))
    .limit(1);
  const opening = toUnits(acct?.initialBalance ?? 0);
  if (opening <= 0n) return;
  await postLedger(tx, {
    accountId,
    userId,
    entryType: 'deposit',
    memo: 'Initial paper capital',
    legs: [
      { accountCode: LEDGER_CODES.cash, amount: opening },
      { accountCode: LEDGER_CODES.ownerEquity, amount: -opening },
    ],
  });
}

/**
 * Posts a balanced double-entry journal transaction. Throws if sum(debit) !== sum(credit).
 */
async function postLedger(
  tx: Executor,
  input: {
    accountId: string;
    userId: string;
    entryType: string;
    legs: LedgerLeg[];
    orderId?: string | null;
    fillId?: string | null;
    memo?: string | null;
  },
): Promise<string> {
  const legs = input.legs.filter((l) => l.amount !== 0n);
  const total = legs.reduce((acc, l) => acc + l.amount, 0n);
  if (total !== 0n) {
    throw new ExecutionError(
      `Ledger invariant violated: unbalanced journal (${fromUnits(total)}).`,
      500,
      'LEDGER_IMBALANCE',
    );
  }
  if (legs.length === 0) return '';
  if (input.entryType !== 'deposit') {
    await ensureOpeningDepositSeed(tx, input.accountId, input.userId);
  }
  const txGroupId = crypto.randomUUID();
  const rows = [];
  for (const leg of legs) {
    const prior = await codeBalanceUnits(tx, input.accountId, leg.accountCode);
    rows.push({
      accountId: input.accountId,
      userId: input.userId,
      txGroupId,
      orderId: input.orderId ?? null,
      fillId: input.fillId ?? null,
      entryType: input.entryType,
      accountCode: leg.accountCode,
      debit: leg.amount > 0n ? fromUnits(leg.amount) : 0,
      credit: leg.amount < 0n ? fromUnits(-leg.amount) : 0,
      balanceAfter: fromUnits(prior + leg.amount),
      memo: input.memo ?? null,
    });
  }
  await tx.insert(ledgerEntries).values(rows);
  return txGroupId;
}

function rollDailyIfNeeded(account: TradingAccount, equityNow: number, now = nowDate()): boolean {
  if (utcDay(account.updatedAt) !== utcDay(now)) {
    account.dailyStartEquity = round8(equityNow);
    return true;
  }
  return false;
}

async function persistAccountMetrics(
  tx: Executor,
  account: TradingAccount,
  metrics: AccountMetrics,
  extra: Partial<TradingAccount> = {},
): Promise<TradingAccount> {
  const [updated] = await tx
    .update(tradingAccounts)
    .set({
      cashBalance: round8(account.cashBalance),
      equity: metrics.equity,
      buyingPower: round8(Math.max(0, account.maxLeverage * metrics.equity - metrics.grossExposure)),
      dailyStartEquity: round8(account.dailyStartEquity),
      updatedAt: nowDate(),
      ...extra,
    })
    .where(eq(tradingAccounts.id, account.id))
    .returning();
  return updated;
}

async function cancelWorkingOrders(
  tx: Executor,
  where: ReturnType<typeof and>,
  actor: OrderActor | string,
  reason: string,
  events: ExecutionNotificationEvent[] | null,
  metadata: Record<string, unknown> = {},
): Promise<Order[]> {
  const candidates = await tx
    .select()
    .from(orders)
    .where(and(where, inArray(orders.status, [...WORKING_ORDER_STATUSES])))
    .for('update');
  const cancelled: Order[] = [];
  for (const o of candidates) {
    const [u] = await tx
      .update(orders)
      .set({ status: 'cancelled', updatedAt: nowDate() })
      .where(eq(orders.id, o.id))
      .returning();
    await insertAudit(tx, o, o.status, 'cancelled', actor, reason, metadata);
    cancelled.push(u);
    events?.push(buildEvent('order_cancelled', u, `${u.side.toUpperCase()} ${u.qty} ${u.symbol} ${u.orderType} order cancelled: ${reason}`));
  }
  return cancelled;
}

function buildEvent(
  type: ExecutionNotificationEvent['type'],
  o: Order,
  message: string,
  price?: number,
): ExecutionNotificationEvent {
  return {
    type,
    category: 'execution',
    userId: o.userId,
    accountId: o.accountId,
    orderId: o.id,
    symbol: o.symbol,
    side: o.side as OrderSide,
    qty: o.qty,
    ...(price !== undefined ? { price } : {}),
    status: o.status as OrderStatus,
    message,
    createdAt: new Date().toISOString(),
  };
}

async function publishEvents(bus: CacheBus, events: readonly ExecutionNotificationEvent[]): Promise<void> {
  for (const ev of events) {
    try {
      await bus.publishJson(userNotificationsChannel(ev.userId), ev);
    } catch {
      // Notification fan-out failures never roll back committed executions
    }
  }
}

// ============================================================================
// Fill application: positions, account, fills, double-entry ledger, audit
// ============================================================================

interface ApplyFillInput {
  account: TradingAccount;
  order: Order;
  fill: BrokerFillReport;
  actor: OrderActor | string;
  marks: Map<string, number>;
  venueStatus?: 'filled' | 'partially_filled';
  brokerOrderId?: string | null;
  reason?: string;
  events: ExecutionNotificationEvent[];
}

interface ApplyFillOutput {
  account: TradingAccount;
  order: Order;
  fill: Fill;
  realizedPnl: number;
  cancelledOrders: Order[];
}

async function applyFill(tx: Executor, input: ApplyFillInput): Promise<ApplyFillOutput> {
  const { account, order, fill, marks } = input;
  const symbol = order.symbol;
  const side = order.side as OrderSide;
  const sign = sideSign(side);
  const fillQty = round8(fill.qty);
  const fillPrice = round8(fill.price);
  if (!(fillQty > 0) || !(fillPrice > 0)) {
    throw new ExecutionError('Invalid fill report (qty/price must be > 0).', 500, 'BROKER_ERROR');
  }

  const [pos] = await tx
    .select()
    .from(positions)
    .where(and(eq(positions.accountId, account.id), eq(positions.symbol, symbol)))
    .limit(1)
    .for('update');

  const currentSigned = pos ? signedPositionQty(pos) : 0;
  const avgEntry = pos?.avgEntryPrice ?? 0;
  const closingQty =
    currentSigned !== 0 && Math.sign(currentSigned) !== sign
      ? Math.min(fillQty, Math.abs(currentSigned))
      : 0;
  const openingQty = round8(fillQty - closingQty);
  const realized = round8(closingQty * (fillPrice - avgEntry) * Math.sign(currentSigned || 1));
  const now = nowDate();
  let becameFlatOrFlipped = false;
  let newSignedBasis = 0;

  if (closingQty > 0 && pos) {
    const remaining = round8(Math.abs(currentSigned) - closingQty);
    if (remaining > EPS) {
      await tx
        .update(positions)
        .set({ qty: remaining, realizedPnl: round8(pos.realizedPnl + realized), updatedAt: now })
        .where(eq(positions.id, pos.id));
      newSignedBasis = Math.sign(currentSigned) * remaining * avgEntry;
    } else if (openingQty > EPS) {
      becameFlatOrFlipped = true;
      await tx
        .update(positions)
        .set({
          side: sign > 0 ? 'long' : 'short',
          qty: openingQty,
          avgEntryPrice: fillPrice,
          stopLoss: order.parentOrderId ? null : (order.stopLoss ?? null),
          takeProfit: order.parentOrderId ? null : (order.takeProfit ?? null),
          realizedPnl: round8(pos.realizedPnl + realized),
          updatedAt: now,
        })
        .where(eq(positions.id, pos.id));
      newSignedBasis = sign * openingQty * fillPrice;
    } else {
      becameFlatOrFlipped = true;
      await tx.delete(positions).where(eq(positions.id, pos.id));
      newSignedBasis = 0;
    }
  } else if (pos) {
    const newQty = round8(Math.abs(currentSigned) + openingQty);
    const newAvg = round8((Math.abs(currentSigned) * avgEntry + openingQty * fillPrice) / newQty);
    await tx
      .update(positions)
      .set({
        qty: newQty,
        avgEntryPrice: newAvg,
        ...(order.stopLoss != null && !order.parentOrderId ? { stopLoss: order.stopLoss } : {}),
        ...(order.takeProfit != null && !order.parentOrderId ? { takeProfit: order.takeProfit } : {}),
        updatedAt: now,
      })
      .where(eq(positions.id, pos.id));
    newSignedBasis = sign * newQty * newAvg;
  } else {
    await tx.insert(positions).values({
      accountId: account.id,
      userId: account.userId,
      symbol,
      side: sign > 0 ? 'long' : 'short',
      qty: openingQty,
      avgEntryPrice: fillPrice,
      stopLoss: order.parentOrderId ? null : (order.stopLoss ?? null),
      takeProfit: order.parentOrderId ? null : (order.takeProfit ?? null),
      realizedPnl: 0,
      updatedAt: now,
    });
    newSignedBasis = sign * openingQty * fillPrice;
  }

  // Immutable fill record
  const [fillRow] = await tx
    .insert(fills)
    .values({
      orderId: order.id,
      accountId: account.id,
      userId: account.userId,
      symbol,
      side,
      qty: fillQty,
      price: fillPrice,
      spreadCost: round8(fill.spreadCost),
      slippageCost: round8(fill.slippageCost),
      commission: round8(fill.commission),
      realizedPnl: realized,
      executedAt: now,
    })
    .returning();

  // Balanced double-entry journal (cash leg is the exact balancing plug)
  const positionLeg = toUnits(sign * (closingQty * avgEntry + openingQty * fillPrice));
  const commissionLeg = toUnits(fill.commission);
  const pnlLeg = -toUnits(realized);
  const cashLeg = -(positionLeg + commissionLeg + pnlLeg);
  await postLedger(tx, {
    accountId: account.id,
    userId: account.userId,
    entryType: 'trade_fill',
    orderId: order.id,
    fillId: fillRow.id,
    memo: `${side.toUpperCase()} ${fillQty} ${symbol} @ ${fillPrice} (spread ${round8(fill.spreadCost)}, slippage ${round8(fill.slippageCost)}, commission ${round8(fill.commission)})`,
    legs: [
      { accountCode: LEDGER_CODES.position(symbol), amount: positionLeg },
      { accountCode: LEDGER_CODES.commission, amount: commissionLeg },
      { accountCode: LEDGER_CODES.realizedPnl, amount: pnlLeg },
      { accountCode: LEDGER_CODES.cash, amount: cashLeg },
    ],
  });
  void newSignedBasis;

  // Account balances (cash moves exactly by the journal's cash leg)
  account.cashBalance = fromUnits(toUnits(account.cashBalance) + cashLeg);
  const allPos = await tx.select().from(positions).where(eq(positions.accountId, account.id));
  marks.set(symbol, fill.midPrice && fill.midPrice > 0 ? fill.midPrice : fillPrice);
  const metrics = computeMetrics(account.cashBalance, allPos, marks);
  const updatedAccount = await persistAccountMetrics(tx, account, metrics);
  Object.assign(account, updatedAccount);

  // Order state
  const prevFilled = order.filledQty ?? 0;
  const newFilled = round8(prevFilled + fillQty);
  const newAvg = round8(((order.avgFillPrice ?? 0) * prevFilled + fillPrice * fillQty) / newFilled);
  const nextStatus: OrderStatus =
    input.venueStatus === 'partially_filled' || newFilled + EPS < order.qty
      ? 'partially_filled'
      : 'filled';
  const [updatedOrder] = await tx
    .update(orders)
    .set({
      filledQty: newFilled,
      avgFillPrice: newAvg,
      status: nextStatus,
      ...(input.brokerOrderId !== undefined ? { brokerOrderId: input.brokerOrderId } : {}),
      updatedAt: now,
    })
    .where(eq(orders.id, order.id))
    .returning();

  await insertAudit(tx, order, order.status, nextStatus, input.actor, input.reason ?? 'Order executed', {
    fillId: fillRow.id,
    qty: fillQty,
    price: fillPrice,
    midPrice: fill.midPrice ?? null,
    spreadCost: round8(fill.spreadCost),
    slippageCost: round8(fill.slippageCost),
    commission: round8(fill.commission),
    realizedPnl: realized,
  });

  input.events.push(
    buildEvent(
      'order_filled',
      updatedOrder,
      `Filled ${side.toUpperCase()} ${fillQty} ${symbol} @ ${fillPrice}${realized !== 0 ? ` · realized P&L ${realized.toFixed(2)}` : ''}`,
      fillPrice,
    ),
  );

  // OCO hygiene: when the position is closed or flipped, any working bracket legs are void
  let cancelledOrders: Order[] = [];
  if (becameFlatOrFlipped) {
    cancelledOrders = await cancelWorkingOrders(
      tx,
      and(
        eq(orders.accountId, account.id),
        eq(orders.symbol, symbol),
        isNotNull(orders.parentOrderId),
        ne(orders.id, order.id),
      ),
      'risk_engine',
      order.parentOrderId
        ? 'OCO sibling bracket leg filled'
        : 'Position closed or reversed; bracket leg voided',
      input.events,
      order.parentOrderId ? { ocoFilledOrderId: order.id } : {},
    );
  }

  return { account, order: updatedOrder, fill: fillRow, realizedPnl: realized, cancelledOrders };
}

async function spawnBracketChildren(
  tx: Executor,
  account: TradingAccount,
  parent: Order,
  qty: number,
  actor: OrderActor | string,
  events: ExecutionNotificationEvent[],
  parentRef?: { id: string; idempotencyKey: string },
): Promise<Order[]> {
  const exitSide: OrderSide = parent.side === 'buy' ? 'sell' : 'buy';
  const ref = parentRef ?? { id: parent.id, idempotencyKey: parent.idempotencyKey };
  const legs: Array<{ suffix: ':sl' | ':tp'; orderType: OrderType; limitPrice: number | null; stopPrice: number | null }> = [];
  if (parent.stopLoss != null) {
    legs.push({ suffix: ':sl', orderType: 'stop', limitPrice: null, stopPrice: parent.stopLoss });
  }
  if (parent.takeProfit != null) {
    legs.push({ suffix: ':tp', orderType: 'limit', limitPrice: parent.takeProfit, stopPrice: null });
  }
  const children: Order[] = [];
  for (const leg of legs) {
    const [child] = await tx
      .insert(orders)
      .values({
        accountId: account.id,
        userId: account.userId,
        idempotencyKey: `${ref.idempotencyKey}${leg.suffix}`.slice(0, 200),
        symbol: parent.symbol,
        side: exitSide,
        orderType: leg.orderType,
        qty: round8(qty),
        filledQty: 0,
        limitPrice: leg.limitPrice,
        stopPrice: leg.stopPrice,
        status: 'open',
        parentOrderId: ref.id,
      })
      .onConflictDoNothing({ target: [orders.accountId, orders.idempotencyKey] })
      .returning();
    if (!child) continue;
    await insertAudit(tx, child, null, 'open', actor, `Bracket ${leg.suffix === ':sl' ? 'stop-loss' : 'take-profit'} leg armed (OCO)`, {
      parentOrderId: ref.id,
    });
    events.push(buildEvent('order_open', child, `Bracket ${leg.suffix === ':sl' ? 'SL' : 'TP'} armed for ${child.symbol} @ ${leg.stopPrice ?? leg.limitPrice}`));
    children.push(child);
  }
  return children;
}

// ============================================================================
// Accounts
// ============================================================================

async function createDefaultAccountRow(db: AppDb, userId: string): Promise<TradingAccount> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`tv-ultra:acct:${userId}`}))`);
    const [existing] = await tx
      .select()
      .from(tradingAccounts)
      .where(eq(tradingAccounts.userId, userId))
      .orderBy(asc(tradingAccounts.createdAt), asc(tradingAccounts.id))
      .limit(1);
    if (existing) return existing;

    const [created] = await tx
      .insert(tradingAccounts)
      .values({
        userId,
        name: 'Primary Paper Account',
        mode: 'paper',
        brokerId: 'paper',
        baseCurrency: 'USD',
        initialBalance: DEFAULT_INITIAL_BALANCE,
        cashBalance: DEFAULT_INITIAL_BALANCE,
        equity: DEFAULT_INITIAL_BALANCE,
        buyingPower: DEFAULT_INITIAL_BALANCE * 2,
        dailyStartEquity: DEFAULT_INITIAL_BALANCE,
      })
      .returning();
    const deposit = toUnits(DEFAULT_INITIAL_BALANCE);
    await postLedger(tx, {
      accountId: created.id,
      userId,
      entryType: 'deposit',
      memo: 'Initial paper capital',
      legs: [
        { accountCode: LEDGER_CODES.cash, amount: deposit },
        { accountCode: LEDGER_CODES.ownerEquity, amount: -deposit },
      ],
    });
    return created;
  });
}

/** Idempotently ensures the user's default $100k paper account exists. */
export async function ensureDefaultTradingAccount(
  userId: string,
  db: AppDb = getDb(),
): Promise<TradingAccountDto> {
  const [existing] = await db
    .select()
    .from(tradingAccounts)
    .where(eq(tradingAccounts.userId, userId))
    .orderBy(asc(tradingAccounts.createdAt), asc(tradingAccounts.id))
    .limit(1);
  const row = existing ?? (await createDefaultAccountRow(db, userId));
  return toAccountDto(row);
}

async function resolveAccountForUser(
  db: AppDb,
  userId: string,
  accountId?: string | null,
): Promise<TradingAccount> {
  if (!accountId) await ensureDefaultTradingAccount(userId, db);
  return selectAccount(db, userId, accountId, false);
}

async function realizedNetPnl(exec: Executor, accountId: string): Promise<number> {
  const rows = await exec
    .select({
      code: ledgerEntries.accountCode,
      bal: sql<string>`coalesce(sum(${ledgerEntries.debit}) - sum(${ledgerEntries.credit}), 0)::text`,
    })
    .from(ledgerEntries)
    .where(
      and(
        eq(ledgerEntries.accountId, accountId),
        inArray(ledgerEntries.accountCode, [LEDGER_CODES.realizedPnl, LEDGER_CODES.commission]),
      ),
    )
    .groupBy(ledgerEntries.accountCode);
  let units = 0n;
  for (const r of rows) units -= parseDecimalUnits(r.bal);
  return fromUnits(units);
}

// ============================================================================
// Order submission
// ============================================================================

interface NormalizedSubmit {
  accountId?: string;
  idempotencyKey: string;
  symbol: string;
  side: OrderSide;
  orderType: OrderType;
  qty: number;
  limitPrice: number | null;
  stopPrice: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  referencePrice: number | null;
  confirmedByUser: boolean;
}

function optPositive(label: string, v: unknown): number | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
    throw new ExecutionError(`${label} must be a finite positive number.`, 400, 'VALIDATION_ERROR');
  }
  return round8(v);
}

export function validateSubmitRequest(req: OrderSubmitRequest): NormalizedSubmit {
  if (!req || typeof req !== 'object') {
    throw new ExecutionError('Order payload is required.', 400, 'VALIDATION_ERROR');
  }
  const key = typeof req.idempotencyKey === 'string' ? req.idempotencyKey.trim() : '';
  if (!key || key.length > 160 || /[\u0000-\u001f\u007f]/.test(key)) {
    throw new ExecutionError('idempotencyKey must be 1-160 printable characters.', 400, 'VALIDATION_ERROR');
  }
  if (!(ORDER_SIDES as readonly string[]).includes(req.side)) {
    throw new ExecutionError('side must be "buy" or "sell".', 400, 'VALIDATION_ERROR');
  }
  if (!(ORDER_TYPES as readonly string[]).includes(req.orderType)) {
    throw new ExecutionError('orderType must be market, limit, stop, or stop_limit.', 400, 'VALIDATION_ERROR');
  }
  if (typeof req.qty !== 'number' || !Number.isFinite(req.qty) || req.qty <= 0 || req.qty > 1e9) {
    throw new ExecutionError('qty must be a finite number > 0.', 400, 'VALIDATION_ERROR');
  }
  const limitPrice = optPositive('limitPrice', req.limitPrice);
  const stopPrice = optPositive('stopPrice', req.stopPrice);
  const stopLoss = optPositive('stopLoss', req.stopLoss);
  const takeProfit = optPositive('takeProfit', req.takeProfit);
  const referencePrice = optPositive('referencePrice', req.referencePrice);
  if ((req.orderType === 'limit' || req.orderType === 'stop_limit') && limitPrice === null) {
    throw new ExecutionError(`limitPrice is required for ${req.orderType} orders.`, 400, 'VALIDATION_ERROR');
  }
  if ((req.orderType === 'stop' || req.orderType === 'stop_limit') && stopPrice === null) {
    throw new ExecutionError(`stopPrice is required for ${req.orderType} orders.`, 400, 'VALIDATION_ERROR');
  }
  if (stopLoss !== null && takeProfit !== null) {
    const ok = req.side === 'buy' ? stopLoss < takeProfit : stopLoss > takeProfit;
    if (!ok) {
      throw new ExecutionError(
        req.side === 'buy'
          ? 'For buy brackets, stopLoss must be below takeProfit.'
          : 'For sell brackets, stopLoss must be above takeProfit.',
        400,
        'VALIDATION_ERROR',
      );
    }
  }
  return {
    accountId: typeof req.accountId === 'string' && req.accountId.trim() ? req.accountId.trim() : undefined,
    idempotencyKey: key,
    symbol: canonicalExecutionSymbol(req.symbol),
    side: req.side,
    orderType: req.orderType,
    qty: round8(req.qty),
    limitPrice,
    stopPrice,
    stopLoss,
    takeProfit,
    referencePrice,
    confirmedByUser: req.confirmedByUser === true,
  };
}

function estimateOrderPrice(input: NormalizedSubmit, quote: BrokerQuote | null): number | null {
  switch (input.orderType) {
    case 'limit':
    case 'stop_limit':
      return input.limitPrice;
    case 'stop':
      return input.stopPrice;
    default:
      return quote?.price ?? input.referencePrice ?? null;
  }
}

interface VenueApplyResult {
  order: Order;
  fills: Fill[];
  children: Order[];
}

async function applyVenueResult(
  tx: Executor,
  account: TradingAccount,
  order: Order,
  result: BrokerSubmitResult,
  actor: OrderActor | string,
  marks: Map<string, number>,
  internalVenue: boolean,
  events: ExecutionNotificationEvent[],
): Promise<VenueApplyResult> {
  if (result.status === 'rejected') {
    const reason = `${result.rejectCode ?? 'REJECTED'}: ${result.rejectReason ?? 'Order rejected by venue.'}`;
    const [u] = await tx
      .update(orders)
      .set({ status: 'rejected', rejectReason: reason.slice(0, 1000), updatedAt: nowDate() })
      .where(eq(orders.id, order.id))
      .returning();
    await insertAudit(tx, order, order.status, 'rejected', 'broker', reason, { brokerId: account.brokerId });
    events.push(buildEvent('order_rejected', u, `Order rejected: ${reason}`));
    return { order: u, fills: [], children: [] };
  }

  if (result.status === 'open' || result.status === 'pending' || (!result.fill && result.status !== 'filled')) {
    const nextStatus: OrderStatus = result.status === 'pending' ? 'pending' : 'open';
    const [u] = await tx
      .update(orders)
      .set({ status: nextStatus, brokerOrderId: result.brokerOrderId, updatedAt: nowDate() })
      .where(eq(orders.id, order.id))
      .returning();
    await insertAudit(tx, order, order.status, nextStatus, 'broker', 'Order accepted and working', {
      brokerOrderId: result.brokerOrderId,
    });
    events.push(buildEvent('order_open', u, `${u.orderType.toUpperCase()} ${u.side} ${u.qty} ${u.symbol} working`));
    return { order: u, fills: [], children: [] };
  }

  if (!result.fill) {
    throw new ExecutionError('Venue reported a fill without execution details.', 502, 'BROKER_ERROR');
  }
  const applied = await applyFill(tx, {
    account,
    order,
    fill: result.fill,
    actor: internalVenue ? 'broker' : 'broker',
    marks,
    venueStatus: result.status === 'partially_filled' ? 'partially_filled' : 'filled',
    brokerOrderId: result.brokerOrderId,
    reason: internalVenue ? 'Paper venue market execution' : `Executed at ${account.brokerId}`,
    events,
  });
  void actor;
  let children: Order[] = [];
  if (internalVenue && !order.parentOrderId && (order.stopLoss != null || order.takeProfit != null)) {
    children = await spawnBracketChildren(tx, account, applied.order, applied.fill.qty, 'risk_engine', events);
  }
  return { order: applied.order, fills: [applied.fill], children };
}

async function loadReplay(exec: Executor, order: Order): Promise<SubmitOrderResult> {
  const [fillRows, childRows] = await Promise.all([
    exec.select().from(fills).where(eq(fills.orderId, order.id)).orderBy(asc(fills.executedAt)),
    exec.select().from(orders).where(eq(orders.parentOrderId, order.id)).orderBy(asc(orders.createdAt)),
  ]);
  return {
    order: toOrderDto(order),
    fills: fillRows.map(toFillDto),
    childOrders: childRows.map(toOrderDto),
    idempotentReplay: true,
  };
}

function buildBrokerContext(
  account: TradingAccount,
  order: Order,
  input: Pick<NormalizedSubmit, 'referencePrice' | 'stopLoss' | 'takeProfit'>,
  quote: BrokerQuote | null,
  internalVenue: boolean,
): BrokerOrderContext {
  return {
    userId: account.userId,
    accountId: account.id,
    orderId: order.id,
    clientOrderId: toVenueClientOrderId(account.id, order.idempotencyKey),
    symbol: order.symbol,
    side: order.side as OrderSide,
    orderType: order.orderType as OrderType,
    qty: order.qty - (order.filledQty ?? 0),
    limitPrice: order.limitPrice,
    stopPrice: order.stopPrice,
    ...(internalVenue ? {} : { stopLoss: input.stopLoss, takeProfit: input.takeProfit }),
    assetClass: assetClassForSymbol(order.symbol),
    quote,
    referencePrice: account.mode === 'paper' ? input.referencePrice : null,
  };
}

async function finalizeExternalOrder(
  db: AppDb,
  userId: string,
  accountId: string,
  orderId: string,
  adapter: BrokerAdapter,
  ctx: BrokerOrderContext,
  actor: OrderActor | string,
  marks: Map<string, number>,
  events: ExecutionNotificationEvent[],
): Promise<VenueApplyResult> {
  let venueResult: BrokerSubmitResult;
  try {
    venueResult = await adapter.submitOrder(ctx);
  } catch (err) {
    venueResult = {
      status: 'rejected',
      brokerOrderId: null,
      rejectCode: err instanceof ExecutionError ? err.code : 'BROKER_ERROR',
      rejectReason: err instanceof Error ? err.message : String(err),
    };
  }
  return db.transaction(async (tx) => {
    const account = await selectAccount(tx, userId, accountId, true);
    const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).limit(1).for('update');
    if (!order) throw new ExecutionError('Order disappeared during execution.', 500, 'INTERNAL_ERROR');
    if (order.status !== 'pending') {
      const existingFills = await tx.select().from(fills).where(eq(fills.orderId, order.id));
      return { order, fills: existingFills, children: [] };
    }
    return applyVenueResult(tx, account, order, venueResult, actor, marks, false, events);
  });
}

/**
 * Submits an order with exactly-once semantics per `(accountId, idempotencyKey)`:
 * human-in-the-loop gate -> pre-trade risk -> venue execution -> atomic position / cash /
 * fills / double-entry ledger / bracket legs / immutable audit trail -> CacheBus notification.
 */
export async function submitOrder(
  userId: string,
  req: OrderSubmitRequest,
  opts: ExecutionOptions = {},
): Promise<SubmitOrderResult> {
  const db = opts.db ?? getDb();
  const bus = opts.cacheBus ?? getCacheBus();
  const actor: OrderActor = opts.actor ?? req.actor ?? 'user';
  const input = validateSubmitRequest(req);

  // Instrument tick/lot rules from the catalog: prices round to the tick grid, bad quantities are rejected.
  const instrumentRules = getInstrumentSpec(input.symbol) ?? undefined;
  const tickLot = normalizeOrderToInstrument(instrumentRules, input);
  let tickLotRejection: { code: string; reason: string } | null = null;
  let tickLotNotes: string[] = [];
  if (tickLot.ok) {
    input.limitPrice = tickLot.limitPrice;
    input.stopPrice = tickLot.stopPrice;
    input.stopLoss = tickLot.stopLoss;
    input.takeProfit = tickLot.takeProfit;
    tickLotNotes = tickLot.notes;
  } else {
    tickLotRejection = { code: tickLot.code, reason: tickLot.reason };
  }

  const preAccount = await resolveAccountForUser(db, userId, input.accountId);
  const brokerId = normalizeBrokerId(preAccount.brokerId);
  const mode = preAccount.mode as BrokerMode;

  if ((mode === 'live' || actor === 'agent') && !input.confirmedByUser) {
    throw new ExecutionError(
      mode === 'live'
        ? 'Live broker orders require explicit human confirmation (confirmedByUser: true).'
        : 'AI agent orders require explicit human confirmation (confirmedByUser: true).',
      409,
      'CONFIRMATION_REQUIRED',
      { mode, brokerId, actor },
    );
  }

  const factory = opts.brokerAdapterFactory ?? createBrokerAdapter;
  const adapter = factory({ userId, brokerId, mode, db, fetchFn: opts.fetchFn, dnsLookup: opts.dnsLookup });
  const internalVenue = isInternalPaperVenue(brokerId);
  if (!internalVenue) {
    await adapter.assertConfigured();
  }

  const qp = makeQuoteProvider(opts, bus);
  const prePositions = await db
    .select({ symbol: positions.symbol })
    .from(positions)
    .where(eq(positions.accountId, preAccount.id));
  const quotes = await resolveQuotes(qp, [...prePositions.map((p) => p.symbol), input.symbol]);
  const quote = quotes.get(input.symbol) ?? null;
  const marks = quotesToMarks(quotes);
  const events: ExecutionNotificationEvent[] = [];

  type Phase1 =
    | { kind: 'replay'; result: SubmitOrderResult }
    | { kind: 'done'; result: VenueApplyResult }
    | { kind: 'external'; order: Order; account: TradingAccount };

  const phase1: Phase1 = await db.transaction(async (tx): Promise<Phase1> => {
    const account = await selectAccount(tx, userId, preAccount.id, true);
    const [existing] = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.accountId, account.id), eq(orders.idempotencyKey, input.idempotencyKey)))
      .limit(1);
    if (existing) return { kind: 'replay', result: await loadReplay(tx, existing) };

    const posRows = await tx.select().from(positions).where(eq(positions.accountId, account.id));
    const metrics = computeMetrics(account.cashBalance, posRows, marks);
    rollDailyIfNeeded(account, metrics.equity);

    const estPrice = estimateOrderPrice(input, quote);
    let rejection: { code: string; reason: string } | null = null;
    if (tickLotRejection) {
      rejection = tickLotRejection;
    } else if (estPrice === null) {
      rejection = {
        code: 'NO_MARKET_PRICE',
        reason: `No live quote available for ${input.symbol}${mode === 'paper' ? ' and no paper referencePrice supplied' : ''}.`,
      };
    } else {
      const riskPositions: RiskPositionState[] = posRows.map((p) => ({
        symbol: p.symbol,
        side: p.side,
        qty: p.qty,
        avgEntryPrice: p.avgEntryPrice,
        markPrice: marks.get(p.symbol),
      }));
      const risk = evaluatePreTradeRisk(
        { ...account, equity: metrics.equity },
        riskPositions,
        input,
        estPrice,
        instrumentRules,
      );
      if (!risk.allowed) {
        rejection = { code: risk.code ?? 'RISK_REJECTED', reason: risk.reason ?? 'Rejected by pre-trade risk.' };
      }
    }

    const [order] = await tx
      .insert(orders)
      .values({
        accountId: account.id,
        userId,
        idempotencyKey: input.idempotencyKey,
        symbol: input.symbol,
        side: input.side,
        orderType: input.orderType,
        qty: input.qty,
        filledQty: 0,
        limitPrice: input.limitPrice,
        stopPrice: input.stopPrice,
        stopLoss: input.stopLoss,
        takeProfit: input.takeProfit,
        status: rejection ? 'rejected' : 'pending',
        rejectReason: rejection ? `${rejection.code}: ${rejection.reason}`.slice(0, 1000) : null,
      })
      .onConflictDoNothing({ target: [orders.accountId, orders.idempotencyKey] })
      .returning();
    if (!order) {
      const [raced] = await tx
        .select()
        .from(orders)
        .where(and(eq(orders.accountId, account.id), eq(orders.idempotencyKey, input.idempotencyKey)))
        .limit(1);
      return { kind: 'replay', result: await loadReplay(tx, raced) };
    }

    await insertAudit(tx, order, null, 'pending', actor, 'Order received', {
      orderType: input.orderType,
      qty: input.qty,
      limitPrice: input.limitPrice,
      stopPrice: input.stopPrice,
      stopLoss: input.stopLoss,
      takeProfit: input.takeProfit,
      estPrice,
      brokerId,
      mode,
      confirmedByUser: input.confirmedByUser,
      ...(tickLotNotes.length > 0 ? { tickAdjustments: tickLotNotes } : {}),
    });

    if (rejection) {
      await insertAudit(tx, order, 'pending', 'rejected', 'risk_engine', rejection.reason, { code: rejection.code });
      await persistAccountMetrics(tx, account, metrics);
      events.push(buildEvent('order_rejected', order, `Order rejected (${rejection.code}): ${rejection.reason}`));
      return { kind: 'done', result: { order, fills: [], children: [] } };
    }

    if (!internalVenue) {
      await persistAccountMetrics(tx, account, metrics);
      return { kind: 'external', order, account };
    }

    const venueResult = await adapter.submitOrder(buildBrokerContext(account, order, input, quote, true));
    if (venueResult.status !== 'filled' && venueResult.status !== 'partially_filled') {
      await persistAccountMetrics(tx, account, metrics);
    }
    const applied = await applyVenueResult(tx, account, order, venueResult, actor, marks, true, events);
    return { kind: 'done', result: applied };
  });

  if (phase1.kind === 'replay') {
    return phase1.result;
  }

  let finalResult: VenueApplyResult;
  if (phase1.kind === 'external') {
    finalResult = await finalizeExternalOrder(
      db,
      userId,
      phase1.account.id,
      phase1.order.id,
      adapter,
      buildBrokerContext(phase1.account, phase1.order, input, quote, false),
      actor,
      marks,
      events,
    );
  } else {
    finalResult = phase1.result;
  }

  await publishEvents(bus, events);
  return {
    order: toOrderDto(finalResult.order),
    fills: finalResult.fills.map(toFillDto),
    childOrders: finalResult.children.map(toOrderDto),
    idempotentReplay: false,
  };
}

// ============================================================================
// Cancel
// ============================================================================

export async function cancelOrder(
  userId: string,
  orderId: string,
  opts: ExecutionOptions = {},
): Promise<OrderDto> {
  const db = opts.db ?? getDb();
  const bus = opts.cacheBus ?? getCacheBus();
  const actor = opts.actor ?? 'user';

  const [pre] = await db
    .select({ order: orders, account: tradingAccounts })
    .from(orders)
    .innerJoin(tradingAccounts, eq(orders.accountId, tradingAccounts.id))
    .where(and(eq(orders.id, orderId), eq(orders.userId, userId)))
    .limit(1);
  if (!pre) throw new ExecutionError('Order not found.', 404, 'NOT_FOUND');
  if (!isWorkingStatus(pre.order.status)) {
    throw new ExecutionError(`Order is ${pre.order.status} and can no longer be cancelled.`, 409, 'ORDER_NOT_CANCELLABLE');
  }

  const brokerId = normalizeBrokerId(pre.account.brokerId);
  if (!isInternalPaperVenue(brokerId) && pre.order.brokerOrderId) {
    const factory = opts.brokerAdapterFactory ?? createBrokerAdapter;
    const adapter = factory({
      userId,
      brokerId,
      mode: pre.account.mode as BrokerMode,
      db,
      fetchFn: opts.fetchFn,
      dnsLookup: opts.dnsLookup,
    });
    const res = await adapter.cancelOrder({
      userId,
      orderId,
      brokerOrderId: pre.order.brokerOrderId,
      symbol: pre.order.symbol,
    });
    if (!res.ok) {
      throw new ExecutionError(res.message ?? 'Broker rejected cancel request.', 502, 'BROKER_ERROR');
    }
  }

  const events: ExecutionNotificationEvent[] = [];
  const cancelled = await db.transaction(async (tx) => {
    await selectAccount(tx, userId, pre.account.id, true);
    const [order] = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.userId, userId)))
      .limit(1)
      .for('update');
    if (!order) throw new ExecutionError('Order not found.', 404, 'NOT_FOUND');
    if (!isWorkingStatus(order.status)) {
      throw new ExecutionError(`Order is ${order.status} and can no longer be cancelled.`, 409, 'ORDER_NOT_CANCELLABLE');
    }
    const [u] = await tx
      .update(orders)
      .set({ status: 'cancelled', updatedAt: nowDate() })
      .where(eq(orders.id, order.id))
      .returning();
    await insertAudit(tx, order, order.status, 'cancelled', actor, 'Cancelled by request', {});
    events.push(buildEvent('order_cancelled', u, `${u.side.toUpperCase()} ${u.qty} ${u.symbol} ${u.orderType} order cancelled`));
    return u;
  });

  await publishEvents(bus, events);
  return toOrderDto(cancelled);
}

// ============================================================================
// Tick-driven matching for working paper orders (limit / stop / stop_limit / brackets)
// ============================================================================

export interface ExecutionTick {
  symbol: string;
  price: number;
  bid?: number;
  ask?: number;
  timestamp?: number;
}

export interface TriggerPendingOrdersResult {
  symbol: string;
  price: number;
  evaluated: number;
  filled: OrderDto[];
  cancelled: OrderDto[];
  rejected: OrderDto[];
  converted: OrderDto[];
}

function stopHit(side: string, stopPrice: number | null, price: number): boolean {
  if (stopPrice == null) return false;
  return side === 'buy' ? price >= stopPrice : price <= stopPrice;
}

/**
 * Evaluates every working paper limit / stop / stop_limit / bracket order for `tick.symbol`
 * across all tenants; fills triggered orders atomically (row-locked, multi-instance safe) and
 * cancels OCO sibling bracket legs.
 */
export async function triggerPendingOrdersOnTick(
  tick: ExecutionTick,
  opts: { db?: AppDb; cacheBus?: CacheBus; quoteProvider?: QuoteProvider } = {},
): Promise<TriggerPendingOrdersResult> {
  const db = opts.db ?? getDb();
  const bus = opts.cacheBus ?? getCacheBus();
  const price = Number(tick?.price);
  const symbol = canonicalExecutionSymbol(String(tick?.symbol ?? ''));
  const out: TriggerPendingOrdersResult = {
    symbol,
    price,
    evaluated: 0,
    filled: [],
    cancelled: [],
    rejected: [],
    converted: [],
  };
  if (!Number.isFinite(price) || price <= 0) return out;

  const quote = { bid: tick.bid, ask: tick.ask };
  const candidates = await db
    .select({ order: orders })
    .from(orders)
    .innerJoin(tradingAccounts, eq(orders.accountId, tradingAccounts.id))
    .where(
      and(
        eq(orders.symbol, symbol),
        inArray(orders.status, ['open', 'partially_filled']),
        inArray(orders.orderType, ['limit', 'stop', 'stop_limit']),
        inArray(tradingAccounts.brokerId, PAPER_BROKER_DB_IDS),
      ),
    )
    .orderBy(asc(orders.createdAt), asc(orders.id));

  out.evaluated = candidates.length;
  const qp = makeQuoteProvider({ quoteProvider: opts.quoteProvider }, bus);
  const assetClass = assetClassForSymbol(symbol);
  const events: ExecutionNotificationEvent[] = [];

  for (const { order: candidate } of candidates) {
    const maybe =
      isOrderTriggered(candidate, price, quote) ||
      (candidate.orderType === 'stop_limit' && stopHit(candidate.side, candidate.stopPrice, price));
    if (!maybe) continue;

    const posSymbols = await db
      .select({ symbol: positions.symbol })
      .from(positions)
      .where(eq(positions.accountId, candidate.accountId));
    const quotes = await resolveQuotes(qp, posSymbols.map((p) => p.symbol).filter((s) => s !== symbol));
    const marks = quotesToMarks(quotes);
    marks.set(symbol, price);

    await db.transaction(async (tx) => {
      const account = await selectAccount(tx, candidate.userId, candidate.accountId, true);
      const [order] = await tx.select().from(orders).where(eq(orders.id, candidate.id)).limit(1).for('update');
      if (!order || !isWorkingStatus(order.status)) return;

      if (account.killSwitchEngaged) {
        const c = await cancelWorkingOrders(tx, eq(orders.id, order.id), 'risk_engine', 'Kill Switch engaged', events);
        out.cancelled.push(...c.map(toOrderDto));
        return;
      }

      const triggered = isOrderTriggered(order, price, quote);
      if (order.orderType === 'stop_limit' && stopHit(order.side, order.stopPrice, price) && !triggered) {
        const [u] = await tx
          .update(orders)
          .set({ orderType: 'limit', updatedAt: nowDate() })
          .where(eq(orders.id, order.id))
          .returning();
        await insertAudit(tx, order, order.status, order.status, 'broker', `Stop ${order.stopPrice} reached @ ${price}; converted to limit ${order.limitPrice}`, { tickPrice: price });
        out.converted.push(toOrderDto(u));
        return;
      }
      if (!triggered) return;

      let qty = round8(order.qty - (order.filledQty ?? 0));
      const posRows = await tx.select().from(positions).where(eq(positions.accountId, account.id));

      if (order.parentOrderId) {
        const pos = posRows.find((p) => p.symbol === symbol);
        const needSide = order.side === 'sell' ? 'long' : 'short';
        if (!pos || pos.side !== needSide || pos.qty <= EPS) {
          const c = await cancelWorkingOrders(
            tx,
            and(eq(orders.accountId, account.id), eq(orders.parentOrderId, order.parentOrderId)),
            'risk_engine',
            'Position already flat; bracket legs voided',
            events,
          );
          out.cancelled.push(...c.map(toOrderDto));
          return;
        }
        qty = Math.min(qty, pos.qty);
      } else {
        const metrics = computeMetrics(account.cashBalance, posRows, marks);
        rollDailyIfNeeded(account, metrics.equity);
        const risk = evaluatePreTradeRisk(
          { ...account, equity: metrics.equity },
          posRows.map((p) => ({ symbol: p.symbol, side: p.side, qty: p.qty, avgEntryPrice: p.avgEntryPrice, markPrice: marks.get(p.symbol) })),
          { symbol, side: order.side as OrderSide, qty },
          price,
        );
        if (!risk.allowed) {
          const reason = `${risk.code}: ${risk.reason}`;
          const [u] = await tx
            .update(orders)
            .set({ status: 'rejected', rejectReason: reason.slice(0, 1000), updatedAt: nowDate() })
            .where(eq(orders.id, order.id))
            .returning();
          await insertAudit(tx, order, order.status, 'rejected', 'risk_engine', risk.reason ?? 'Rejected on trigger', { code: risk.code, tickPrice: price });
          events.push(buildEvent('order_rejected', u, `Triggered order rejected (${risk.code}): ${risk.reason}`));
          out.rejected.push(toOrderDto(u));
          return;
        }
      }

      const side = order.side as OrderSide;
      const sign = sideSign(side);
      const pricing = calculateExecutionPricing(price, side, qty, assetClass);
      let fillPrice = pricing.fillPrice;
      if (order.orderType === 'limit' || order.orderType === 'stop_limit') {
        const lp = order.limitPrice!;
        fillPrice = side === 'buy' ? Math.min(fillPrice, lp) : Math.max(fillPrice, lp);
      }
      const adverse = Math.max(0, sign * (fillPrice - price) * qty);
      const spreadCost = round8(Math.min(pricing.spreadCost, adverse));
      const slippageCost = round8(Math.max(0, adverse - spreadCost));

      const applied = await applyFill(tx, {
        account,
        order,
        fill: { qty, price: fillPrice, spreadCost, slippageCost, commission: pricing.commission, midPrice: price },
        actor: 'broker',
        marks,
        reason: `${order.orderType} trigger @ ${price}`,
        events,
      });
      out.filled.push(toOrderDto(applied.order));
      if (applied.cancelledOrders.length > 0) {
        out.cancelled.push(...applied.cancelledOrders.map(toOrderDto));
      }

      if (!order.parentOrderId && (order.stopLoss != null || order.takeProfit != null)) {
        await spawnBracketChildren(tx, account, applied.order, applied.fill.qty, 'risk_engine', events);
      }
      if (order.parentOrderId) {
        const siblings = await cancelWorkingOrders(
          tx,
          and(
            eq(orders.accountId, account.id),
            eq(orders.parentOrderId, order.parentOrderId),
            ne(orders.id, order.id),
          ),
          'risk_engine',
          'OCO sibling bracket leg filled',
          events,
          { ocoFilledOrderId: order.id },
        );
        out.cancelled.push(...siblings.map(toOrderDto));
      }
    });
  }

  await publishEvents(bus, events);
  return out;
}

// ============================================================================
// Kill Switch
// ============================================================================

export interface KillSwitchResult {
  account: TradingAccountDto;
  cancelledOrders: OrderDto[];
  killedBots: TradingBotDto[];
  flattenOrders: OrderDto[];
}

export async function engageKillSwitch(
  userId: string,
  accountId: string | null | undefined,
  reason: string,
  opts: KillSwitchOptions = {},
): Promise<KillSwitchResult> {
  const db = opts.db ?? getDb();
  const bus = opts.cacheBus ?? getCacheBus();
  const actor = opts.actor ?? 'user';
  const why = (reason || 'Manual Kill Switch engaged').slice(0, 500);
  const pre = await resolveAccountForUser(db, userId, accountId);
  const brokerId = normalizeBrokerId(pre.brokerId);
  const internalVenue = isInternalPaperVenue(brokerId);

  const qp = makeQuoteProvider(opts, bus);
  const posSymbols = await db.select({ symbol: positions.symbol }).from(positions).where(eq(positions.accountId, pre.id));
  const quotes = await resolveQuotes(qp, posSymbols.map((p) => p.symbol));
  const marks = quotesToMarks(quotes);
  const events: ExecutionNotificationEvent[] = [];
  const externalFlatten: Order[] = [];

  const result = await db.transaction(async (tx) => {
    const account = await selectAccount(tx, userId, pre.id, true);
    const [engaged] = await tx
      .update(tradingAccounts)
      .set({ killSwitchEngaged: true, killSwitchReason: why, updatedAt: nowDate() })
      .where(eq(tradingAccounts.id, account.id))
      .returning();
    Object.assign(account, engaged);

    const cancelled = await cancelWorkingOrders(
      tx,
      eq(orders.accountId, account.id),
      actor,
      `Kill Switch engaged: ${why}`,
      events,
      { killSwitch: true },
    );

    const killed = await tx
      .update(tradingBots)
      .set({ status: 'killed', updatedAt: nowDate() })
      .where(and(eq(tradingBots.userId, userId), eq(tradingBots.status, 'running')))
      .returning();

    const flattenOrders: Order[] = [];
    if (opts.flattenPositions) {
      const posRows = await tx.select().from(positions).where(eq(positions.accountId, account.id));
      const stamp = Date.now().toString(36);
      for (const p of posRows) {
        const exitSide: OrderSide = p.side === 'long' ? 'sell' : 'buy';
        const [flat] = await tx
          .insert(orders)
          .values({
            accountId: account.id,
            userId,
            idempotencyKey: `killswitch:${stamp}:${p.symbol}`,
            symbol: p.symbol,
            side: exitSide,
            orderType: 'market',
            qty: p.qty,
            filledQty: 0,
            status: 'pending',
          })
          .returning();
        await insertAudit(tx, flat, null, 'pending', 'risk_engine', `Kill Switch flatten: ${why}`, { killSwitch: true });
        if (!internalVenue) {
          externalFlatten.push(flat);
          flattenOrders.push(flat);
          continue;
        }
        const mid = marks.get(p.symbol) ?? opts.latestPrices?.[p.symbol] ?? p.avgEntryPrice;
        const pricing = calculateExecutionPricing(mid, exitSide, p.qty, assetClassForSymbol(p.symbol));
        const applied = await applyFill(tx, {
          account,
          order: flat,
          fill: {
            qty: pricing.qty,
            price: pricing.fillPrice,
            spreadCost: pricing.spreadCost,
            slippageCost: pricing.slippageCost,
            commission: pricing.commission,
            midPrice: mid,
          },
          actor: 'risk_engine',
          marks,
          reason: `Kill Switch flatten @ ${mid}`,
          events,
        });
        flattenOrders.push(applied.order);
      }
    }

    events.push({
      type: 'kill_switch_engaged',
      category: 'execution',
      userId,
      accountId: account.id,
      message: `Kill Switch engaged: ${why} (${cancelled.length} orders cancelled, ${killed.length} bots killed${opts.flattenPositions ? `, ${flattenOrders.length} positions flattened` : ''})`,
      createdAt: new Date().toISOString(),
    });
    return { account, cancelled, killed, flattenOrders };
  });

  // External venues: route flatten orders to the broker after the kill-switch commit
  if (externalFlatten.length > 0) {
    const factory = opts.brokerAdapterFactory ?? createBrokerAdapter;
    const adapter = factory({ userId, brokerId, mode: pre.mode as BrokerMode, db, fetchFn: opts.fetchFn, dnsLookup: opts.dnsLookup });
    for (let i = 0; i < result.flattenOrders.length; i += 1) {
      const o = result.flattenOrders[i];
      if (!externalFlatten.includes(o)) continue;
      const finalized = await finalizeExternalOrder(
        db,
        userId,
        result.account.id,
        o.id,
        adapter,
        buildBrokerContext(result.account, o, { referencePrice: null, stopLoss: null, takeProfit: null }, quotes.get(o.symbol) ?? null, false),
        'risk_engine',
        marks,
        events,
      );
      result.flattenOrders[i] = finalized.order;
    }
  }

  await publishEvents(bus, events);
  const snapshotAccount = await selectAccount(db, userId, result.account.id, false);
  return {
    account: toAccountDto(snapshotAccount),
    cancelledOrders: result.cancelled.map(toOrderDto),
    killedBots: result.killed.map(toBotDto),
    flattenOrders: result.flattenOrders.map(toOrderDto),
  };
}

export async function resetKillSwitch(
  userId: string,
  accountId: string | null | undefined,
  opts: ExecutionOptions = {},
): Promise<TradingAccountDto> {
  const db = opts.db ?? getDb();
  const bus = opts.cacheBus ?? getCacheBus();
  const pre = await resolveAccountForUser(db, userId, accountId);
  const [updated] = await db
    .update(tradingAccounts)
    .set({ killSwitchEngaged: false, killSwitchReason: null, updatedAt: nowDate() })
    .where(and(eq(tradingAccounts.id, pre.id), eq(tradingAccounts.userId, userId)))
    .returning();
  await publishEvents(bus, [
    {
      type: 'kill_switch_reset',
      category: 'execution',
      userId,
      accountId: pre.id,
      message: 'Kill Switch reset; trading re-enabled.',
      createdAt: new Date().toISOString(),
    },
  ]);
  return toAccountDto(updated);
}

// ============================================================================
// Risk limits & broker mode
// ============================================================================

function boundedLimit(label: string, v: unknown, min: number, max: number): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
    throw new ExecutionError(`${label} must be between ${min} and ${max}.`, 400, 'VALIDATION_ERROR');
  }
  return v;
}

export async function updateRiskLimits(
  userId: string,
  accountId: string | null | undefined,
  limits: RiskLimitsUpdate,
  opts: ExecutionOptions = {},
): Promise<TradingAccountDto> {
  const db = opts.db ?? getDb();
  const bus = opts.cacheBus ?? getCacheBus();
  const maxPositionPct = boundedLimit('maxPositionPct', limits?.maxPositionPct, 0.1, 1000);
  const maxDailyDrawdownPct = boundedLimit('maxDailyDrawdownPct', limits?.maxDailyDrawdownPct, 0.1, 100);
  const maxLeverage = boundedLimit('maxLeverage', limits?.maxLeverage, 0.1, 50);
  const pre = await resolveAccountForUser(db, userId, accountId);

  const updated = await db.transaction(async (tx) => {
    const account = await selectAccount(tx, userId, pre.id, true);
    const posRows = await tx.select().from(positions).where(eq(positions.accountId, account.id));
    const metrics = computeMetrics(account.cashBalance, posRows, new Map());
    rollDailyIfNeeded(account, metrics.equity);
    if (maxLeverage !== undefined) account.maxLeverage = maxLeverage;
    return persistAccountMetrics(tx, account, metrics, {
      ...(maxPositionPct !== undefined ? { maxPositionPct } : {}),
      ...(maxDailyDrawdownPct !== undefined ? { maxDailyDrawdownPct } : {}),
      ...(maxLeverage !== undefined ? { maxLeverage } : {}),
    });
  });

  await publishEvents(bus, [
    {
      type: 'risk_limits_updated',
      category: 'execution',
      userId,
      accountId: updated.id,
      message: `Risk limits updated: max position ${updated.maxPositionPct}%, max daily drawdown ${updated.maxDailyDrawdownPct}%, max leverage ${updated.maxLeverage}x`,
      createdAt: new Date().toISOString(),
    },
  ]);
  return toAccountDto(updated);
}

/**
 * Switches the account's execution venue. Changing venue requires a flat account
 * (no open positions or working orders) so paper inventory can never leak into a live broker.
 */
export async function switchBrokerMode(
  userId: string,
  accountId: string | null | undefined,
  update: BrokerModeUpdate,
  opts: ExecutionOptions = {},
): Promise<TradingAccountDto> {
  const db = opts.db ?? getDb();
  const bus = opts.cacheBus ?? getCacheBus();
  const mode = update?.mode;
  const brokerId = update?.brokerId;
  if (mode !== 'paper' && mode !== 'live') {
    throw new ExecutionError('mode must be "paper" or "live".', 400, 'VALIDATION_ERROR');
  }
  if (!(BROKER_IDS as readonly string[]).includes(brokerId)) {
    throw new ExecutionError('brokerId must be paper, alpaca, ibkr, or binance.', 400, 'VALIDATION_ERROR');
  }
  if (mode === 'live' && brokerId === 'paper') {
    throw new ExecutionError('Live mode requires an external broker (alpaca, ibkr, or binance).', 400, 'VALIDATION_ERROR');
  }
  const pre = await resolveAccountForUser(db, userId, accountId);

  if (brokerId !== 'paper') {
    const factory = opts.brokerAdapterFactory ?? createBrokerAdapter;
    await factory({ userId, brokerId, mode, db, fetchFn: opts.fetchFn, dnsLookup: opts.dnsLookup }).assertConfigured();
  }

  const updated = await db.transaction(async (tx) => {
    const account = await selectAccount(tx, userId, pre.id, true);
    const changing = normalizeBrokerId(account.brokerId) !== brokerId || account.mode !== mode;
    if (changing) {
      const [openPos] = await tx.select({ id: positions.id }).from(positions).where(eq(positions.accountId, account.id)).limit(1);
      const [working] = await tx
        .select({ id: orders.id })
        .from(orders)
        .where(and(eq(orders.accountId, account.id), inArray(orders.status, [...WORKING_ORDER_STATUSES])))
        .limit(1);
      if (openPos || working) {
        throw new ExecutionError(
          'Flatten all positions and cancel working orders before switching broker or mode.',
          409,
          'CONFLICT',
        );
      }
    }
    const [u] = await tx
      .update(tradingAccounts)
      .set({ mode, brokerId, updatedAt: nowDate() })
      .where(eq(tradingAccounts.id, account.id))
      .returning();
    return u;
  });

  await publishEvents(bus, [
    {
      type: 'broker_mode_changed',
      category: 'execution',
      userId,
      accountId: updated.id,
      message: `Execution venue set to ${brokerId} (${mode}).`,
      createdAt: new Date().toISOString(),
    },
  ]);
  return toAccountDto(updated);
}

// ============================================================================
// Paper account reset (balanced closing journal; history stays immutable)
// ============================================================================

export async function resetPaperAccount(
  userId: string,
  accountId: string | null | undefined,
  initialCash = DEFAULT_INITIAL_BALANCE,
  opts: ExecutionOptions = {},
): Promise<TradingAccountDto> {
  const db = opts.db ?? getDb();
  const bus = opts.cacheBus ?? getCacheBus();
  if (!Number.isFinite(initialCash) || initialCash < 1000 || initialCash > 100_000_000) {
    throw new ExecutionError('initialCash must be between 1,000 and 100,000,000.', 400, 'VALIDATION_ERROR');
  }
  const pre = await resolveAccountForUser(db, userId, accountId);
  if (pre.mode !== 'paper' || !isInternalPaperVenue(normalizeBrokerId(pre.brokerId))) {
    throw new ExecutionError('Only internal paper accounts can be reset.', 409, 'CONFLICT');
  }
  const events: ExecutionNotificationEvent[] = [];
  const updated = await db.transaction(async (tx) => {
    const account = await selectAccount(tx, userId, pre.id, true);
    await ensureOpeningDepositSeed(tx, account.id, userId);
    await cancelWorkingOrders(tx, eq(orders.accountId, account.id), opts.actor ?? 'user', 'Paper account reset', events);

    const balances = await tx
      .select({
        code: ledgerEntries.accountCode,
        bal: sql<string>`coalesce(sum(${ledgerEntries.debit}) - sum(${ledgerEntries.credit}), 0)::text`,
      })
      .from(ledgerEntries)
      .where(eq(ledgerEntries.accountId, account.id))
      .groupBy(ledgerEntries.accountCode);

    const legs: LedgerLeg[] = [];
    for (const b of balances) {
      if (b.code === LEDGER_CODES.ownerEquity || b.code === LEDGER_CODES.cash) continue;
      const bal = parseDecimalUnits(b.bal);
      if (bal !== 0n) legs.push({ accountCode: b.code, amount: -bal });
    }
    const cashBal = balances.find((b) => b.code === LEDGER_CODES.cash);
    const cashDelta = toUnits(initialCash) - parseDecimalUnits(cashBal?.bal ?? '0');
    legs.push({ accountCode: LEDGER_CODES.cash, amount: cashDelta });
    const plug = -legs.reduce((acc, l) => acc + l.amount, 0n);
    legs.push({ accountCode: LEDGER_CODES.ownerEquity, amount: plug });
    await postLedger(tx, {
      accountId: account.id,
      userId,
      entryType: 'account_reset',
      memo: `Paper account reset to ${initialCash}`,
      legs,
    });

    await tx.delete(positions).where(eq(positions.accountId, account.id));
    const [u] = await tx
      .update(tradingAccounts)
      .set({
        initialBalance: initialCash,
        cashBalance: initialCash,
        equity: initialCash,
        buyingPower: round8(initialCash * account.maxLeverage),
        dailyStartEquity: initialCash,
        killSwitchEngaged: false,
        killSwitchReason: null,
        updatedAt: nowDate(),
      })
      .where(eq(tradingAccounts.id, account.id))
      .returning();
    return u;
  });
  await publishEvents(bus, events);
  return toAccountDto(updated);
}

// ============================================================================
// Position brackets (manual SL/TP edits on an open position)
// ============================================================================

export async function setPositionBrackets(
  userId: string,
  accountId: string | null | undefined,
  rawSymbol: string,
  brackets: { stopLoss?: number | null; takeProfit?: number | null },
  opts: ExecutionOptions = {},
): Promise<{ position: PositionDto; childOrders: OrderDto[] }> {
  const db = opts.db ?? getDb();
  const bus = opts.cacheBus ?? getCacheBus();
  const symbol = canonicalExecutionSymbol(rawSymbol);
  const sl = brackets.stopLoss === null ? null : optPositive('stopLoss', brackets.stopLoss);
  const tp = brackets.takeProfit === null ? null : optPositive('takeProfit', brackets.takeProfit);
  const pre = await resolveAccountForUser(db, userId, accountId);
  const events: ExecutionNotificationEvent[] = [];

  const res = await db.transaction(async (tx) => {
    const account = await selectAccount(tx, userId, pre.id, true);
    const [pos] = await tx
      .select()
      .from(positions)
      .where(and(eq(positions.accountId, account.id), eq(positions.symbol, symbol)))
      .limit(1)
      .for('update');
    if (!pos) throw new ExecutionError(`No open position for ${symbol}.`, 404, 'NOT_FOUND');
    const nextSl = brackets.stopLoss === undefined ? pos.stopLoss : sl;
    const nextTp = brackets.takeProfit === undefined ? pos.takeProfit : tp;
    if (nextSl != null && nextTp != null) {
      const ok = pos.side === 'long' ? nextSl < nextTp : nextSl > nextTp;
      if (!ok) throw new ExecutionError('Stop-loss must be on the losing side of take-profit.', 400, 'VALIDATION_ERROR');
    }
    await cancelWorkingOrders(
      tx,
      and(eq(orders.accountId, account.id), eq(orders.symbol, symbol), isNotNull(orders.parentOrderId)),
      opts.actor ?? 'user',
      'Bracket legs replaced',
      events,
    );
    const [updatedPos] = await tx
      .update(positions)
      .set({ stopLoss: nextSl ?? null, takeProfit: nextTp ?? null, updatedAt: nowDate() })
      .where(eq(positions.id, pos.id))
      .returning();
    const stamp = Date.now().toString(36);
    const pseudoParent = {
      side: pos.side === 'long' ? 'buy' : 'sell',
      symbol,
      stopLoss: nextSl ?? null,
      takeProfit: nextTp ?? null,
    } as Order;
    const children = await spawnBracketChildren(tx, account, pseudoParent, pos.qty, opts.actor ?? 'user', events, {
      id: `position:${pos.id}:${stamp}`,
      idempotencyKey: `bracket:${pos.id}:${stamp}`,
    });
    return { position: updatedPos, children };
  });
  await publishEvents(bus, events);
  return { position: toPositionDto(res.position), childOrders: res.children.map(toOrderDto) };
}

// ============================================================================
// Snapshot & listings
// ============================================================================

export async function getAccountSnapshot(
  userId: string,
  accountId?: string | null,
  opts: ExecutionOptions & { limit?: number } = {},
): Promise<ExecutionAccountSnapshot> {
  const db = opts.db ?? getDb();
  const bus = opts.cacheBus ?? getCacheBus();
  const limit = Math.min(1000, Math.max(1, opts.limit ?? SNAPSHOT_LIMIT));
  const account = await resolveAccountForUser(db, userId, accountId);

  const [posRows, orderRows, fillRows, ledgerRows, auditRows, botRows, realized] = await Promise.all([
    db.select().from(positions).where(eq(positions.accountId, account.id)).orderBy(asc(positions.symbol)),
    db
      .select()
      .from(orders)
      .where(and(eq(orders.accountId, account.id), eq(orders.userId, userId)))
      .orderBy(desc(orders.createdAt), desc(orders.id))
      .limit(limit),
    db
      .select()
      .from(fills)
      .where(and(eq(fills.accountId, account.id), eq(fills.userId, userId)))
      .orderBy(desc(fills.executedAt), desc(fills.id))
      .limit(limit),
    db
      .select()
      .from(ledgerEntries)
      .where(and(eq(ledgerEntries.accountId, account.id), eq(ledgerEntries.userId, userId)))
      .orderBy(desc(ledgerEntries.createdAt), asc(ledgerEntries.txGroupId), asc(ledgerEntries.id))
      .limit(limit),
    db
      .select()
      .from(orderAuditLogs)
      .where(and(eq(orderAuditLogs.accountId, account.id), eq(orderAuditLogs.userId, userId)))
      .orderBy(desc(orderAuditLogs.createdAt), desc(orderAuditLogs.id))
      .limit(limit),
    db
      .select()
      .from(tradingBots)
      .where(eq(tradingBots.userId, userId))
      .orderBy(desc(tradingBots.createdAt)),
    realizedNetPnl(db, account.id),
  ]);

  const quotes = await resolveQuotes(makeQuoteProvider(opts, bus), posRows.map((p) => p.symbol));
  const marks = quotesToMarks(quotes);
  const metrics = computeMetrics(account.cashBalance, posRows, marks);

  return {
    account: toAccountDto(account, metrics, realized),
    positions: posRows.map((p) => toPositionDto(p, marks.get(p.symbol))),
    orders: orderRows.map(toOrderDto),
    fills: fillRows.map(toFillDto),
    ledger: ledgerRows.map(toLedgerDto),
    auditLogs: auditRows.map(toAuditDto),
    bots: botRows.map(toBotDto),
  };
}

export async function listLedgerEntries(
  userId: string,
  opts: ExecutionOptions & { accountId?: string | null; limit?: number } = {},
): Promise<LedgerEntryDto[]> {
  const db = opts.db ?? getDb();
  const account = await resolveAccountForUser(db, userId, opts.accountId);
  const rows = await db
    .select()
    .from(ledgerEntries)
    .where(and(eq(ledgerEntries.accountId, account.id), eq(ledgerEntries.userId, userId)))
    .orderBy(desc(ledgerEntries.createdAt), asc(ledgerEntries.txGroupId), asc(ledgerEntries.id))
    .limit(Math.min(1000, Math.max(1, opts.limit ?? SNAPSHOT_LIMIT)));
  return rows.map(toLedgerDto);
}

export async function listAuditLogs(
  userId: string,
  opts: ExecutionOptions & { accountId?: string | null; orderId?: string; limit?: number } = {},
): Promise<OrderAuditLogDto[]> {
  const db = opts.db ?? getDb();
  const account = await resolveAccountForUser(db, userId, opts.accountId);
  const rows = await db
    .select()
    .from(orderAuditLogs)
    .where(
      and(
        eq(orderAuditLogs.accountId, account.id),
        eq(orderAuditLogs.userId, userId),
        ...(opts.orderId ? [eq(orderAuditLogs.orderId, opts.orderId)] : []),
      ),
    )
    .orderBy(desc(orderAuditLogs.createdAt), desc(orderAuditLogs.id))
    .limit(Math.min(1000, Math.max(1, opts.limit ?? SNAPSHOT_LIMIT)));
  return rows.map(toAuditDto);
}

// ============================================================================
// Trading bots CRUD (24/7 worker evaluates `running` bots)
// ============================================================================

function assertBotStatus(status: unknown): TradingBotStatus {
  if (typeof status !== 'string' || !(TRADING_BOT_STATUSES as readonly string[]).includes(status)) {
    throw new ExecutionError('status must be running, paused, stopped, killed, or error.', 400, 'VALIDATION_ERROR');
  }
  return status as TradingBotStatus;
}

export async function listBots(
  userId: string,
  opts: { db?: AppDb; accountId?: string | null } = {},
): Promise<TradingBotDto[]> {
  const db = opts.db ?? getDb();
  const rows = await db
    .select()
    .from(tradingBots)
    .where(
      and(eq(tradingBots.userId, userId), ...(opts.accountId ? [eq(tradingBots.accountId, opts.accountId)] : [])),
    )
    .orderBy(desc(tradingBots.createdAt), desc(tradingBots.id));
  return rows.map(toBotDto);
}

export async function createBot(
  userId: string,
  input: CreateTradingBotRequest,
  opts: { db?: AppDb } = {},
): Promise<TradingBotDto> {
  const db = opts.db ?? getDb();
  const name = typeof input?.name === 'string' ? input.name.trim().slice(0, 120) : '';
  if (!name) throw new ExecutionError('Bot name is required.', 400, 'VALIDATION_ERROR');
  const symbol = canonicalExecutionSymbol(input.symbol);
  const status = input.status ? assertBotStatus(input.status) : 'paused';
  const pre = await resolveAccountForUser(db, userId, input.accountId);
  // Account row lock serialises this insert against engageKillSwitch (which kills running bots).
  const row = await db.transaction(async (tx) => {
    const account = await selectAccount(tx, userId, pre.id, true);
    if (status === 'running' && account.killSwitchEngaged) {
      throw new ExecutionError('Kill Switch is engaged; reset it before starting a bot.', 409, 'KILL_SWITCH_ENGAGED');
    }
    const [inserted] = await tx
      .insert(tradingBots)
      .values({
        userId,
        accountId: account.id,
        strategyId: input.strategyId ?? null,
        name,
        symbol,
        timeframe: (input.timeframe ?? '15m').slice(0, 16),
        status,
        config: input.config && typeof input.config === 'object' ? input.config : {},
      })
      .returning();
    return inserted;
  });
  return toBotDto(row);
}

export async function updateBot(
  userId: string,
  botId: string,
  patch: UpdateTradingBotRequest,
  opts: { db?: AppDb } = {},
): Promise<TradingBotDto> {
  const db = opts.db ?? getDb();
  const [bot] = await db
    .select()
    .from(tradingBots)
    .where(and(eq(tradingBots.id, botId), eq(tradingBots.userId, userId)))
    .limit(1);
  if (!bot) throw new ExecutionError('Bot not found.', 404, 'NOT_FOUND');
  const status = patch.status !== undefined ? assertBotStatus(patch.status) : undefined;
  // Account row lock serialises the check-and-update against engageKillSwitch.
  const row = await db.transaction(async (tx) => {
    if (status === 'running') {
      const account = await selectAccount(tx, userId, bot.accountId, true);
      if (account.killSwitchEngaged) {
        throw new ExecutionError('Kill Switch is engaged; reset it before starting a bot.', 409, 'KILL_SWITCH_ENGAGED');
      }
    }
    const [updated] = await tx
    .update(tradingBots)
    .set({
      ...(status !== undefined ? { status } : {}),
      ...(typeof patch.name === 'string' && patch.name.trim() ? { name: patch.name.trim().slice(0, 120) } : {}),
      ...(patch.config && typeof patch.config === 'object'
        ? { config: { ...((bot.config ?? {}) as Record<string, unknown>), ...patch.config } }
        : {}),
      updatedAt: nowDate(),
    })
    .where(and(eq(tradingBots.id, botId), eq(tradingBots.userId, userId)))
    .returning();
    return updated;
  });
  return toBotDto(row);
}

export async function updateBotStatus(
  userId: string,
  botId: string,
  status: TradingBotStatus,
  opts: { db?: AppDb } = {},
): Promise<TradingBotDto> {
  return updateBot(userId, botId, { status }, opts);
}

export async function deleteBot(
  userId: string,
  botId: string,
  opts: { db?: AppDb } = {},
): Promise<boolean> {
  const db = opts.db ?? getDb();
  const deleted = await db
    .delete(tradingBots)
    .where(and(eq(tradingBots.id, botId), eq(tradingBots.userId, userId)))
    .returning({ id: tradingBots.id });
  return deleted.length > 0;
}

/** Records bot evaluation progress (used by the 24/7 forward-test worker). */
export async function markBotEvaluated(
  userId: string,
  botId: string,
  configPatch: Record<string, unknown> = {},
  opts: { db?: AppDb } = {},
): Promise<void> {
  const db = opts.db ?? getDb();
  const [bot] = await db
    .select()
    .from(tradingBots)
    .where(and(eq(tradingBots.id, botId), eq(tradingBots.userId, userId)))
    .limit(1);
  if (!bot) return;
  await db
    .update(tradingBots)
    .set({
      lastEvaluatedAt: nowDate(),
      config: { ...((bot.config ?? {}) as Record<string, unknown>), ...configPatch },
      updatedAt: nowDate(),
    })
    .where(eq(tradingBots.id, botId));
}

// ============================================================================
// Broker reconciliation (non-paper accounts): sync remote order state into the local books
// ============================================================================

export interface ReconcileResult {
  accounts: number;
  ordersChecked: number;
  fillsApplied: number;
  cancelled: number;
  rejected: number;
  opened: number;
  /** Orders the venue does not know (HTTP 404). Left untouched; never fabricated. */
  unknownAtBroker: number;
  discrepancies: number;
  errors: string[];
}

/**
 * Compares every working order of every non-paper account (Alpaca, Binance, IBKR) that has a
 * venue order id with the venue's own report, then applies only what the venue states:
 * new (partial) fills through the normal fill path (positions, fills, balanced double-entry
 * ledger), broker-side cancels/rejects, and pending -> open confirmations. Each change writes
 * an `order_audit_logs` row with actor `reconciliation`. Idempotent: an unchanged venue state
 * changes nothing. Paper accounts are never touched.
 */
export async function reconcileBrokerOrders(
  opts: ExecutionOptions & { accountId?: string } = {},
): Promise<ReconcileResult> {
  const db = opts.db ?? getDb();
  const bus = opts.cacheBus ?? getCacheBus();
  const factory = opts.brokerAdapterFactory ?? createBrokerAdapter;
  const result: ReconcileResult = {
    accounts: 0,
    ordersChecked: 0,
    fillsApplied: 0,
    cancelled: 0,
    rejected: 0,
    opened: 0,
    unknownAtBroker: 0,
    discrepancies: 0,
    errors: [],
  };

  const accountRows = await db
    .select()
    .from(tradingAccounts)
    .where(
      and(
        inArray(tradingAccounts.brokerId, ['alpaca', 'binance', 'ibkr']),
        opts.accountId ? eq(tradingAccounts.id, opts.accountId) : undefined,
      ),
    );

  for (const acct of accountRows) {
    const brokerId = normalizeBrokerId(acct.brokerId);
    if (isInternalPaperVenue(brokerId)) continue;
    const working = await db
      .select()
      .from(orders)
      .where(
        and(
          eq(orders.accountId, acct.id),
          inArray(orders.status, [...WORKING_ORDER_STATUSES]),
          isNotNull(orders.brokerOrderId),
        ),
      )
      .orderBy(asc(orders.createdAt));
    if (working.length === 0) continue;
    result.accounts += 1;

    let adapter: BrokerAdapter;
    try {
      adapter = factory({
        userId: acct.userId,
        brokerId,
        mode: acct.mode as BrokerMode,
        db,
        fetchFn: opts.fetchFn,
        dnsLookup: opts.dnsLookup,
      });
      if (typeof adapter.getOrderStatus !== 'function') continue;
      await adapter.assertConfigured();
    } catch (err) {
      result.errors.push(`${acct.id}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }

    for (const candidate of working) {
      result.ordersChecked += 1;
      let report: Awaited<ReturnType<NonNullable<BrokerAdapter['getOrderStatus']>>>;
      try {
        report = await adapter.getOrderStatus!({
          userId: acct.userId,
          orderId: candidate.id,
          brokerOrderId: candidate.brokerOrderId!,
          symbol: candidate.symbol,
        });
      } catch (err) {
        result.errors.push(`${candidate.id}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      if (!report) {
        result.unknownAtBroker += 1;
        continue;
      }

      const events: ExecutionNotificationEvent[] = [];
      try {
        await db.transaction(async (tx) => {
          const account = await selectAccount(tx, acct.userId, acct.id, true);
          const [order0] = await tx
            .select()
            .from(orders)
            .where(eq(orders.id, candidate.id))
            .limit(1)
            .for('update');
          if (!order0 || !isWorkingStatus(order0.status)) return;
          let order: Order = order0;
          const meta = { brokerId, brokerOrderId: order.brokerOrderId, venueState: report!.state, venueFilledQty: report!.filledQty };

          // 1) New fills reported by the venue
          const localFilled = order.filledQty ?? 0;
          const delta = round8(report!.filledQty - localFilled);
          if (delta < -EPS) {
            result.discrepancies += 1;
            await insertAudit(tx, order, order.status, order.status, 'reconciliation',
              `Venue reports fewer filled units (${report!.filledQty}) than recorded locally (${localFilled}); no change applied`, meta);
          } else if (delta > EPS) {
            const avg = report!.avgFillPrice;
            if (avg === null || !(avg > 0)) {
              result.discrepancies += 1;
              await insertAudit(tx, order, order.status, order.status, 'reconciliation',
                'Venue reports a fill without an average price; fill not applied', meta);
            } else {
              const prior = (order.avgFillPrice ?? 0) * localFilled;
              let price = (avg * report!.filledQty - prior) / delta;
              if (!(price > 0) || !Number.isFinite(price)) price = avg;
              price = round8(price);
              const commission =
                report!.commission > 0 && report!.filledQty > 0
                  ? round8((report!.commission * delta) / report!.filledQty)
                  : 0;
              const applied = await applyFill(tx, {
                account,
                order,
                fill: { qty: delta, price, spreadCost: 0, slippageCost: 0, commission, midPrice: price },
                actor: 'reconciliation',
                marks: new Map<string, number>(),
                venueStatus: report!.state === 'filled' ? 'filled' : 'partially_filled',
                reason: `Reconciled with ${brokerId}: venue reports ${report!.filledQty} filled @ avg ${avg}`,
                events,
              });
              order = applied.order;
              result.fillsApplied += 1;
              if (report!.state === 'filled' && order.status !== 'filled') {
                const [u] = await tx
                  .update(orders)
                  .set({ status: 'filled', updatedAt: nowDate() })
                  .where(eq(orders.id, order.id))
                  .returning();
                await insertAudit(tx, order, order.status, 'filled', 'reconciliation', `Venue reports order filled (${report!.filledQty})`, meta);
                order = u;
              }
            }
          }

          // 2) Terminal / state changes stated by the venue
          if (!isWorkingStatus(order.status)) return;
          if (report!.state === 'cancelled') {
            const [u] = await tx
              .update(orders)
              .set({ status: 'cancelled', updatedAt: nowDate() })
              .where(eq(orders.id, order.id))
              .returning();
            await insertAudit(tx, order, order.status, 'cancelled', 'reconciliation',
              `Cancelled at broker${report!.message ? ` (${report!.message})` : ''}`, meta);
            events.push(buildEvent('order_cancelled', u, `${u.side.toUpperCase()} ${u.qty} ${u.symbol} order cancelled at ${brokerId}`));
            result.cancelled += 1;
          } else if (report!.state === 'rejected') {
            const reason = `BROKER_REJECTED: ${report!.message ?? 'Order rejected by broker.'}`;
            const [u] = await tx
              .update(orders)
              .set({ status: 'rejected', rejectReason: reason.slice(0, 1000), updatedAt: nowDate() })
              .where(eq(orders.id, order.id))
              .returning();
            await insertAudit(tx, order, order.status, 'rejected', 'reconciliation', reason, meta);
            events.push(buildEvent('order_rejected', u, `Order rejected by ${brokerId}: ${reason}`));
            result.rejected += 1;
          } else if (report!.state === 'open' && order.status === 'pending') {
            const [u] = await tx
              .update(orders)
              .set({ status: 'open', updatedAt: nowDate() })
              .where(eq(orders.id, order.id))
              .returning();
            await insertAudit(tx, order, 'pending', 'open', 'reconciliation', 'Broker confirms order is working', meta);
            events.push(buildEvent('order_open', u, `${u.orderType.toUpperCase()} ${u.side} ${u.qty} ${u.symbol} working at ${brokerId}`));
            result.opened += 1;
          }
        });
      } catch (err) {
        result.errors.push(`${candidate.id}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      await publishEvents(bus, events);
    }
  }
  return result;
}
