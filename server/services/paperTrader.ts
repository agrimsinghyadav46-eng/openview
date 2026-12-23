import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import type {
  ExecutionAccountSnapshot,
  OrderActor,
  OrderDto,
  TradingBotDto,
} from '../../shared/executionTypes.js';
import type {
  OHLCVBar,
  PaperAccountState,
  PaperFirewallConfig,
  PaperManualOrderRequest,
  PaperOrderLog,
  PaperPosition,
  PaperTradingBot,
  StrategyRuleSpec,
  Timeframe,
} from '../../shared/types.js';
import { evaluateBarDecision } from '../../shared/strategyEngine.js';
import type { CacheBus } from '../cache/redisBus.js';
import type { AppDb } from '../db/client.js';
import {
  ExecutionError,
  createBot,
  deleteBot,
  engageKillSwitch,
  getAccountSnapshot,
  listBots,
  markBotEvaluated,
  resetPaperAccount as resetPaperAccountInDb,
  setPositionBrackets,
  submitOrder,
  updateBot,
  updateRiskLimits,
} from '../execution/executionService.js';
import { getOHLCVBars } from './marketData.js';
import { auditStrategyDescriptionAndSpec } from './strategyCompiler.js';

// ============================================================================
// Paper-trading facade backed 100% by PostgreSQL executionService.
//
// ZERO in-memory mutable account state:
// - All authenticated API routes (`/api/paper/*`) call the `*ForUser` async
//   helpers below, scoped strictly by `req.auth!.user.id` and `getRequestDb(req)`.
// - Legacy synchronous helper signatures are kept compiling for untouched callers
//   (e.g., `tradingAgent.ts`, `server.ts`) as stateless shims that never store or
//   mutate module-level account state.
// ============================================================================

export interface PaperTradingContext {
  userId?: string;
  db?: AppDb;
  cacheBus?: CacheBus;
  actor?: OrderActor;
  confirmedByUser?: boolean;
}

const paperContextStorage = new AsyncLocalStorage<PaperTradingContext>();

/** Binds a per-request paper trading context (user, db, cache bus) for scoped callers. */
export function runWithPaperTradingContext<T>(
  ctx: PaperTradingContext,
  fn: () => Promise<T>,
): Promise<T> {
  return paperContextStorage.run(ctx, fn);
}

interface ResolvedPaperContext {
  userId: string;
  db?: AppDb;
  cacheBus?: CacheBus;
  actor: OrderActor;
  confirmedByUser: boolean;
}

function resolveCtx(userId: string, ctx?: PaperTradingContext): ResolvedPaperContext {
  const scoped = paperContextStorage.getStore();
  const resolvedUserId = userId || ctx?.userId || scoped?.userId || '';
  if (!resolvedUserId) {
    throw new ExecutionError(
      'Paper trading requires an authenticated user context.',
      401,
      'UNAUTHORIZED',
    );
  }
  return {
    userId: resolvedUserId,
    db: ctx?.db ?? scoped?.db,
    cacheBus: ctx?.cacheBus ?? scoped?.cacheBus,
    actor: ctx?.actor ?? scoped?.actor ?? 'user',
    confirmedByUser: ctx?.confirmedByUser ?? scoped?.confirmedByUser ?? false,
  };
}

function svcOpts(c: ResolvedPaperContext) {
  return {
    ...(c.db ? { db: c.db } : {}),
    ...(c.cacheBus ? { cacheBus: c.cacheBus } : {}),
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Creates a fresh, stateless default PaperAccountState (never stored or mutated in memory). */
function createStatelessPaperState(initialCash = 100_000): PaperAccountState {
  const nowIso = new Date().toISOString();
  const cash = Math.max(1000, Number.isFinite(initialCash) ? initialCash : 100_000);
  return {
    mode: 'paper_only',
    initialCash: cash,
    cash,
    equity: cash,
    realizedPnl: 0,
    unrealizedPnl: 0,
    dailyPnl: 0,
    dailyLossLimitPct: 5.0,
    killSwitchActive: false,
    firewall: {
      maxOpenPositions: 50,
      maxTotalExposurePct: 200,
      cooldownAfterLossSec: 0,
      maxOrdersPerMinute: 120,
    },
    equityHistory: [{ timestamp: nowIso, equity: cash, cash }],
    daemonRunning: false,
    bots: [],
    positions: [],
    orders: [],
    updatedAt: nowIso,
  };
}

// ============================================================================
// Snapshot -> legacy PaperAccountState projection
// ============================================================================

function mapBotStatus(status: string): PaperTradingBot['status'] {
  switch (status) {
    case 'running':
      return 'armed';
    case 'killed':
      return 'killed';
    case 'halted_daily_loss':
      return 'halted_daily_loss';
    default:
      return 'paused';
  }
}

function toLegacyBot(b: TradingBotDto): PaperTradingBot {
  const cfg = b.config ?? {};
  return {
    id: b.id,
    name: b.name,
    symbol: b.symbol,
    timeframe: b.timeframe as Timeframe,
    status: mapBotStatus(String(b.status)),
    spec: (cfg.spec ?? {}) as StrategyRuleSpec,
    approvedMasterPrompt: typeof cfg.approvedMasterPrompt === 'string' ? cfg.approvedMasterPrompt : '',
    lastEvaluatedBarTime: typeof cfg.lastEvaluatedBarTime === 'number' ? cfg.lastEvaluatedBarTime : null,
    tradesExecuted: typeof cfg.tradesExecuted === 'number' ? cfg.tradesExecuted : 0,
    realizedPnl: typeof cfg.realizedPnl === 'number' ? cfg.realizedPnl : 0,
    createdAt: b.createdAt,
  };
}

function botIdFromKey(key: string): string {
  const m = /^bot:([^:]+):/.exec(key);
  return m ? m[1] : 'manual';
}

function toLegacyOrderLog(
  o: OrderDto,
  fillByOrder: Map<string, { price: number; commission: number; realizedPnl: number }>,
  botNames: Map<string, string>,
): PaperOrderLog | null {
  const fill = fillByOrder.get(o.id);
  const botId = botIdFromKey(o.idempotencyKey);
  let action: PaperOrderLog['action'];
  if (o.status === 'rejected') action = 'blocked_risk';
  else if (o.status !== 'filled' && o.status !== 'partially_filled') return null;
  else if (o.idempotencyKey.startsWith('killswitch:')) action = 'kill_switch';
  else if (o.bracketRole === 'stop_loss') action = 'stop_loss';
  else if (o.bracketRole === 'take_profit') action = 'take_profit';
  else if (fill && fill.realizedPnl !== 0) action = o.side === 'sell' ? 'close_long' : 'close_short';
  else action = o.side === 'buy' ? 'open_long' : 'open_short';

  return {
    id: o.id,
    timestamp: o.updatedAt,
    botId,
    botName: botId === 'manual' ? 'Manual Paper Ticket' : (botNames.get(botId) ?? botId),
    symbol: o.symbol,
    side: o.side,
    action,
    quantity: action === 'blocked_risk' ? 0 : o.filledQty,
    price: round4(fill?.price ?? o.avgFillPrice ?? o.limitPrice ?? o.stopPrice ?? 0),
    commission: round2(fill?.commission ?? 0),
    ...(fill && fill.realizedPnl !== 0 ? { realizedPnl: round2(fill.realizedPnl - fill.commission) } : {}),
    reason: o.rejectReason ?? `${o.orderType.toUpperCase()} ${o.side} ${o.qty} ${o.symbol}`,
    ruleTrace: [],
  };
}

export function snapshotToPaperState(snap: ExecutionAccountSnapshot): PaperAccountState {
  const { account } = snap;
  const fillByOrder = new Map<string, { price: number; commission: number; realizedPnl: number }>();
  for (const f of snap.fills) {
    const prev = fillByOrder.get(f.orderId);
    fillByOrder.set(f.orderId, {
      price: f.price,
      commission: (prev?.commission ?? 0) + f.commission,
      realizedPnl: (prev?.realizedPnl ?? 0) + f.realizedPnl,
    });
  }
  const botNames = new Map(snap.bots.map((b) => [b.id, b.name]));
  const positions: PaperPosition[] = snap.positions.map((p) => ({
    symbol: p.symbol,
    side: p.side,
    quantity: p.qty,
    avgEntryPrice: round4(p.avgEntryPrice),
    currentPrice: round4(p.markPrice),
    ...(p.stopLoss != null ? { stopLossPrice: round4(p.stopLoss) } : {}),
    ...(p.takeProfit != null ? { takeProfitPrice: round4(p.takeProfit) } : {}),
    unrealizedPnl: round2(p.unrealizedPnl),
    unrealizedPnlPct: round2(p.unrealizedPnlPct),
    openedAt: p.updatedAt,
    botId: 'manual',
  }));
  const ordersLog = snap.orders
    .map((o) => toLegacyOrderLog(o, fillByOrder, botNames))
    .filter((x): x is PaperOrderLog => x !== null);

  const firewall: PaperFirewallConfig = {
    maxOpenPositions: 50,
    maxTotalExposurePct: round2(account.maxLeverage * 100),
    cooldownAfterLossSec: 0,
    maxOrdersPerMinute: 120,
  };

  return {
    mode: 'paper_only',
    initialCash: account.initialBalance,
    cash: round2(account.cashBalance),
    equity: round2(account.equity),
    realizedPnl: round2(account.realizedPnl),
    unrealizedPnl: round2(account.unrealizedPnl),
    dailyPnl: round2(account.equity - account.dailyStartEquity),
    dailyLossLimitPct: account.maxDailyDrawdownPct,
    killSwitchActive: account.killSwitchEngaged,
    ...(account.killSwitchReason ? { killSwitchReason: account.killSwitchReason } : {}),
    firewall,
    equityHistory: [
      { timestamp: account.createdAt, equity: account.initialBalance, cash: account.initialBalance },
      { timestamp: new Date().toISOString(), equity: round2(account.equity), cash: round2(account.cashBalance) },
    ],
    daemonRunning: snap.bots.some((b) => b.status === 'running'),
    bots: snap.bots.map(toLegacyBot),
    positions,
    orders: ordersLog,
    updatedAt: account.updatedAt,
  };
}

async function loadState(c: ResolvedPaperContext): Promise<PaperAccountState> {
  const snap = await getAccountSnapshot(c.userId, undefined, svcOpts(c));
  return snapshotToPaperState(snap);
}

export type PaperResult = { ok: boolean; state: PaperAccountState; error?: string };

async function wrap(c: ResolvedPaperContext, fn: () => Promise<string | void>): Promise<PaperResult> {
  try {
    const maybeError = await fn();
    const state = await loadState(c);
    return maybeError ? { ok: false, state, error: maybeError } : { ok: true, state };
  } catch (err) {
    if (!(err instanceof ExecutionError)) throw err;
    return { ok: false, state: await loadState(c), error: err.message };
  }
}

// ============================================================================
// Multi-tenant Postgres-backed async API (used by server/routes/strategy.ts)
// ============================================================================

export async function getPaperAccountStateForUser(
  userId: string,
  ctx?: PaperTradingContext,
): Promise<PaperAccountState> {
  return loadState(resolveCtx(userId, ctx));
}

export async function resetPaperAccountForUser(
  userId: string,
  initialCash = 100_000,
  ctx?: PaperTradingContext,
): Promise<PaperAccountState> {
  const c = resolveCtx(userId, ctx);
  await resetPaperAccountInDb(c.userId, undefined, Math.max(1000, initialCash), svcOpts(c));
  return loadState(c);
}

export async function deployPaperBotForUser(
  userId: string,
  input: {
    name?: string;
    symbol: string;
    timeframe: Timeframe;
    spec: StrategyRuleSpec;
    approvedMasterPrompt: string;
  },
  ctx?: PaperTradingContext,
): Promise<{ ok: boolean; state: PaperAccountState; bot?: PaperTradingBot; error?: string }> {
  const c = resolveCtx(userId, ctx);
  if (!input.approvedMasterPrompt || !input.approvedMasterPrompt.trim()) {
    return {
      ok: false,
      state: await loadState(c),
      error: 'Approved Master Prompt is required before deploying an automated paper bot.',
    };
  }
  const issues = auditStrategyDescriptionAndSpec(input.approvedMasterPrompt, input.spec);
  const critical = issues.filter((i) => i.severity === 'critical');
  if (critical.length > 0) {
    return {
      ok: false,
      state: await loadState(c),
      error: `Strict rule gate blocked deployment: ${critical.map((x) => x.explanation).join(' | ')}`,
    };
  }
  const symbol = input.symbol.trim().toUpperCase();
  try {
    const bot = await createBot(
      c.userId,
      {
        name: input.name?.trim() || `${symbol} Auto-Paper Bot`,
        symbol,
        timeframe: input.timeframe,
        status: 'running',
        config: {
          spec: { ...input.spec, symbol, timeframe: input.timeframe },
          approvedMasterPrompt: input.approvedMasterPrompt,
          lastEvaluatedBarTime: null,
          tradesExecuted: 0,
          realizedPnl: 0,
        },
      },
      svcOpts(c),
    );
    const state = await loadState(c);
    return { ok: true, state, bot: state.bots.find((b) => b.id === bot.id) ?? toLegacyBot(bot) };
  } catch (err) {
    if (!(err instanceof ExecutionError)) throw err;
    return { ok: false, state: await loadState(c), error: err.message };
  }
}

export async function togglePaperBotStatusForUser(
  userId: string,
  botId: string,
  ctx?: PaperTradingContext,
): Promise<PaperResult> {
  const c = resolveCtx(userId, ctx);
  return wrap(c, async () => {
    const bots = await listBots(c.userId, svcOpts(c));
    const bot = bots.find((b) => b.id === botId);
    if (!bot) return 'Bot not found.';
    await updateBot(
      c.userId,
      botId,
      { status: bot.status === 'running' ? 'paused' : 'running' },
      svcOpts(c),
    );
  });
}

export async function deletePaperBotForUser(
  userId: string,
  botId: string,
  ctx?: PaperTradingContext,
): Promise<PaperAccountState> {
  const c = resolveCtx(userId, ctx);
  await deleteBot(c.userId, botId, svcOpts(c));
  return loadState(c);
}

export async function executeManualPaperTradeForUser(
  userId: string,
  input: {
    symbol: string;
    side: 'long' | 'short';
    notionalUsd?: number;
    quantity?: number;
    livePrice: number;
    stopLossPct?: number;
    takeProfitPct?: number;
    reason?: string;
    idempotencyKey?: string;
  },
  ctx?: PaperTradingContext,
): Promise<PaperResult> {
  const c = resolveCtx(userId, ctx);
  const price = Number(input.livePrice);
  if (!Number.isFinite(price) || price <= 0) {
    return { ok: false, state: await loadState(c), error: 'Invalid live price.' };
  }
  const qty =
    Number.isFinite(input.quantity) && (input.quantity as number) > 0
      ? (input.quantity as number)
      : Math.max(10, Number(input.notionalUsd ?? 1000)) / price;
  const slPct = input.stopLossPct && input.stopLossPct > 0 ? input.stopLossPct / 100 : 0.02;
  const tpPct = input.takeProfitPct && input.takeProfitPct > 0 ? input.takeProfitPct / 100 : 0.05;
  const isLong = input.side === 'long';

  return wrap(c, async () => {
    const result = await submitOrder(
      c.userId,
      {
        idempotencyKey: input.idempotencyKey?.trim() || `manual:${crypto.randomUUID()}`,
        symbol: input.symbol,
        side: isLong ? 'buy' : 'sell',
        orderType: 'market',
        qty: Math.round(qty * 1e6) / 1e6,
        referencePrice: price,
        stopLoss: round4(isLong ? price * (1 - slPct) : price * (1 + slPct)),
        takeProfit: round4(isLong ? price * (1 + tpPct) : price * (1 - tpPct)),
        confirmedByUser: c.confirmedByUser,
      },
      { ...svcOpts(c), actor: c.actor },
    );
    if (result.order.status === 'rejected') return result.order.rejectReason ?? 'Order rejected.';
  });
}

export async function placeManualPaperOrderForUser(
  userId: string,
  req: PaperManualOrderRequest,
  ctx?: PaperTradingContext,
): Promise<PaperResult> {
  let livePrice = req.price;
  if (!livePrice || !Number.isFinite(livePrice) || livePrice <= 0) {
    const res = await getOHLCVBars({ symbol: req.symbol, timeframe: '1D', limit: 5, userId });
    livePrice = res.bars[res.bars.length - 1]?.close ?? 0;
  }
  return executeManualPaperTradeForUser(
    userId,
    {
      symbol: req.symbol,
      side: req.side,
      notionalUsd: req.notionalUsd,
      quantity: req.quantity,
      livePrice,
      stopLossPct: req.stopLossPct,
      takeProfitPct: req.takeProfitPct,
      reason: req.note,
    },
    ctx,
  );
}

export async function closePaperPositionForUser(
  userId: string,
  _botId: string,
  symbol: string,
  exitPrice?: number,
  ctx?: PaperTradingContext,
): Promise<PaperResult> {
  const c = resolveCtx(userId, ctx);
  return wrap(c, async () => {
    const snap = await getAccountSnapshot(c.userId, undefined, svcOpts(c));
    const sym = symbol.trim().toUpperCase();
    const pos = snap.positions.find((p) => p.symbol === sym);
    if (!pos) return `No open position found for ${sym}.`;
    const result = await submitOrder(
      c.userId,
      {
        idempotencyKey: `close:${crypto.randomUUID()}`,
        symbol: pos.symbol,
        side: pos.side === 'long' ? 'sell' : 'buy',
        orderType: 'market',
        qty: pos.qty,
        referencePrice:
          exitPrice && Number.isFinite(exitPrice) && exitPrice > 0 ? exitPrice : pos.markPrice,
        confirmedByUser: c.confirmedByUser,
      },
      { ...svcOpts(c), actor: c.actor },
    );
    if (result.order.status === 'rejected') return result.order.rejectReason ?? 'Close order rejected.';
  });
}

export async function updatePaperPositionBracketsForUser(
  userId: string,
  _botId: string,
  symbol: string,
  stopLossPrice?: number,
  takeProfitPrice?: number,
  ctx?: PaperTradingContext,
): Promise<PaperResult> {
  const c = resolveCtx(userId, ctx);
  return wrap(c, async () => {
    await setPositionBrackets(
      c.userId,
      undefined,
      symbol,
      {
        ...(stopLossPrice !== undefined ? { stopLoss: stopLossPrice } : {}),
        ...(takeProfitPrice !== undefined ? { takeProfit: takeProfitPrice } : {}),
      },
      { ...svcOpts(c), actor: c.actor },
    );
  });
}

export async function updatePaperFirewallForUser(
  userId: string,
  patch: Partial<PaperFirewallConfig> & {
    maxPositionPct?: number;
    maxDailyDrawdownPct?: number;
    maxLeverage?: number;
  },
  ctx?: PaperTradingContext,
): Promise<PaperAccountState> {
  const c = resolveCtx(userId, ctx);
  const limits = {
    ...(typeof patch.maxPositionPct === 'number' ? { maxPositionPct: patch.maxPositionPct } : {}),
    ...(typeof patch.maxDailyDrawdownPct === 'number'
      ? { maxDailyDrawdownPct: patch.maxDailyDrawdownPct }
      : {}),
    ...(typeof patch.maxLeverage === 'number'
      ? { maxLeverage: patch.maxLeverage }
      : typeof patch.maxTotalExposurePct === 'number'
        ? { maxLeverage: Math.max(0.1, patch.maxTotalExposurePct / 100) }
        : {}),
  };
  if (Object.keys(limits).length > 0) {
    await updateRiskLimits(c.userId, undefined, limits, svcOpts(c));
  }
  return loadState(c);
}

/**
 * Engages the persistent Kill Switch: cancels working orders, kills running bots and
 * market-flattens every open paper position for `userId`.
 */
export async function triggerPaperKillSwitchForUser(
  userId: string,
  reason = 'Manual Kill Switch triggered by operator',
  latestPrices?: Record<string, number>,
  ctx?: PaperTradingContext,
): Promise<PaperAccountState> {
  const c = resolveCtx(userId, ctx);
  await engageKillSwitch(c.userId, undefined, reason, {
    ...svcOpts(c),
    actor: c.actor,
    flattenPositions: true,
    latestPrices,
  });
  return loadState(c);
}

/**
 * Evaluates the user's running bots for `symbol` on the latest bar and routes signals
 * through the Postgres OMS with deterministic idempotency keys (`bot:<botId>:<barTime>:<side>`).
 */
export async function evaluatePaperBotsForSymbolForUser(
  userId: string,
  input: { symbol: string; timeframe: Timeframe; bars: OHLCVBar[]; livePrice?: number },
  ctx?: PaperTradingContext,
): Promise<PaperAccountState> {
  const c = resolveCtx(userId, ctx);
  const sym = input.symbol.trim().toUpperCase();
  const lastBar = input.bars[input.bars.length - 1];
  const markPrice = input.livePrice && input.livePrice > 0 ? input.livePrice : lastBar?.close;
  if (!lastBar || !markPrice) return loadState(c);

  const snap = await getAccountSnapshot(c.userId, undefined, svcOpts(c));
  if (snap.account.killSwitchEngaged) return snapshotToPaperState(snap);

  const bots = snap.bots.filter((b) => b.status === 'running' && b.symbol === sym);
  for (const bot of bots) {
    const cfg = bot.config ?? {};
    if (cfg.lastEvaluatedBarTime === lastBar.time) continue;
    const spec = cfg.spec as StrategyRuleSpec | undefined;
    if (!spec || !spec.risk) continue;

    const trace = evaluateBarDecision(input.bars, spec, input.bars.length - 1);
    const fresh = await getAccountSnapshot(c.userId, undefined, svcOpts(c));
    const pos = fresh.positions.find((p) => p.symbol === sym);
    const keyBase = `bot:${bot.id}:${lastBar.time}`;
    let tradesExecuted = typeof cfg.tradesExecuted === 'number' ? cfg.tradesExecuted : 0;

    try {
      if (pos) {
        const exit =
          (pos.side === 'long' && (trace.exitLongPassed || trace.entryShortPassed)) ||
          (pos.side === 'short' && (trace.exitShortPassed || trace.entryLongPassed));
        if (exit) {
          const side = pos.side === 'long' ? 'sell' : 'buy';
          const r = await submitOrder(
            c.userId,
            {
              idempotencyKey: `${keyBase}:${side}`,
              symbol: sym,
              side,
              orderType: 'market',
              qty: pos.qty,
              referencePrice: markPrice,
            },
            { ...svcOpts(c), actor: 'worker' },
          );
          if (r.order.status === 'filled' && !r.idempotentReplay) tradesExecuted += 1;
        }
      } else if (trace.entryLongPassed || trace.entryShortPassed) {
        const isLong = trace.entryLongPassed;
        const maxPct = Math.min(100, Math.max(1, spec.risk.maxPositionPct)) / 100;
        const slPct = Math.max(0.001, spec.risk.stopLossPct / 100);
        const tpPct = Math.max(0.001, spec.risk.takeProfitPct / 100);
        const equity = fresh.account.equity;
        const riskBudget = equity * (Math.max(0.1, spec.risk.riskPerTradePct) / 100);
        const notional = Math.min(
          fresh.account.cashBalance * 0.95,
          equity * maxPct,
          riskBudget / slPct,
        );
        const qty = Math.floor((notional / markPrice) * 1e6) / 1e6;
        if (qty > 0) {
          const side = isLong ? 'buy' : 'sell';
          const r = await submitOrder(
            c.userId,
            {
              idempotencyKey: `${keyBase}:${side}`,
              symbol: sym,
              side,
              orderType: 'market',
              qty,
              referencePrice: markPrice,
              stopLoss: round4(isLong ? markPrice * (1 - slPct) : markPrice * (1 + slPct)),
              takeProfit: round4(isLong ? markPrice * (1 + tpPct) : markPrice * (1 - tpPct)),
            },
            { ...svcOpts(c), actor: 'worker' },
          );
          if (r.order.status === 'filled' && !r.idempotentReplay) tradesExecuted += 1;
        }
      }
    } catch (err) {
      if (!(err instanceof ExecutionError)) throw err;
      await markBotEvaluated(c.userId, bot.id, { lastError: errMessage(err) }, svcOpts(c));
    }

    await markBotEvaluated(
      c.userId,
      bot.id,
      { lastEvaluatedBarTime: lastBar.time, tradesExecuted, lastReason: trace.reason },
      svcOpts(c),
    );
  }
  return loadState(c);
}

// ============================================================================
// Legacy helper shims (compile-compatible for untouched sync callers; zero in-memory state)
// ============================================================================

const LEGACY_UNSCOPED_ERROR =
  'In-memory unscoped paper trading has been retired. Use authenticated Postgres execution endpoints (/api/execution/* or /api/paper/*).';

/** @deprecated Use `getPaperAccountStateForUser(userId)` backed by PostgreSQL. */
export function getPaperAccountState(): PaperAccountState {
  return createStatelessPaperState();
}

/** @deprecated Use `resetPaperAccountForUser(userId, initialCash)` backed by PostgreSQL. */
export function resetPaperAccount(initialCash = 100_000): PaperAccountState {
  return createStatelessPaperState(initialCash);
}

/** @deprecated Use `deployPaperBotForUser(userId, input)` backed by PostgreSQL. */
export function deployPaperBot(_input: {
  name?: string;
  symbol: string;
  timeframe: Timeframe;
  spec: StrategyRuleSpec;
  approvedMasterPrompt: string;
}): { ok: boolean; state: PaperAccountState; bot?: PaperTradingBot; error?: string } {
  return { ok: false, state: createStatelessPaperState(), error: LEGACY_UNSCOPED_ERROR };
}

/** @deprecated Use `togglePaperBotStatusForUser(userId, botId)` backed by PostgreSQL. */
export function togglePaperBotStatus(_botId: string): PaperResult {
  return { ok: false, state: createStatelessPaperState(), error: LEGACY_UNSCOPED_ERROR };
}

/** @deprecated Use `deletePaperBotForUser(userId, botId)` backed by PostgreSQL. */
export function deletePaperBot(_botId: string): PaperAccountState {
  return createStatelessPaperState();
}

/** @deprecated Use `executeManualPaperTradeForUser(userId, input)` backed by PostgreSQL. */
export function executeManualPaperTrade(_input: {
  symbol: string;
  side: 'long' | 'short';
  notionalUsd?: number;
  quantity?: number;
  livePrice: number;
  stopLossPct?: number;
  takeProfitPct?: number;
  reason?: string;
}): PaperResult {
  return { ok: false, state: createStatelessPaperState(), error: LEGACY_UNSCOPED_ERROR };
}

/**
 * Legacy async helper: routes to PostgreSQL executionService when called inside
 * `runWithPaperTradingContext` (or with explicit `ctx.userId`); otherwise fails safely
 * without mutating any global state.
 */
export async function placeManualPaperOrder(
  req: PaperManualOrderRequest,
  ctx?: PaperTradingContext,
): Promise<PaperResult> {
  const scoped = paperContextStorage.getStore();
  const userId = ctx?.userId ?? scoped?.userId;
  if (!userId) {
    return { ok: false, state: createStatelessPaperState(), error: LEGACY_UNSCOPED_ERROR };
  }
  return placeManualPaperOrderForUser(userId, req, ctx);
}

/** @deprecated Use `closePaperPositionForUser(userId, botId, symbol, exitPrice)` backed by PostgreSQL. */
export function closePaperPosition(
  _botId: string,
  _symbol: string,
  _exitPrice?: number,
): PaperResult {
  return { ok: false, state: createStatelessPaperState(), error: LEGACY_UNSCOPED_ERROR };
}

/** @deprecated Use `updatePaperPositionBracketsForUser(userId, botId, symbol, sl, tp)` backed by PostgreSQL. */
export function updatePaperPositionBrackets(
  _botId: string,
  _symbol: string,
  _stopLossPrice?: number,
  _takeProfitPrice?: number,
): PaperResult {
  return { ok: false, state: createStatelessPaperState(), error: LEGACY_UNSCOPED_ERROR };
}

/** @deprecated Use `updatePaperFirewallForUser(userId, patch)` backed by PostgreSQL. */
export function updatePaperFirewall(patch: Partial<PaperFirewallConfig>): PaperAccountState {
  const state = createStatelessPaperState();
  state.firewall = {
    ...state.firewall,
    ...(patch.maxOpenPositions !== undefined ? { maxOpenPositions: patch.maxOpenPositions } : {}),
    ...(patch.maxTotalExposurePct !== undefined
      ? { maxTotalExposurePct: patch.maxTotalExposurePct }
      : {}),
    ...(patch.cooldownAfterLossSec !== undefined
      ? { cooldownAfterLossSec: patch.cooldownAfterLossSec }
      : {}),
    ...(patch.maxOrdersPerMinute !== undefined
      ? { maxOrdersPerMinute: patch.maxOrdersPerMinute }
      : {}),
  };
  return state;
}

/** @deprecated Use `triggerPaperKillSwitchForUser(userId, reason, latestPrices)` backed by PostgreSQL. */
export function triggerPaperKillSwitch(
  reason = 'Manual Kill Switch triggered by operator',
  _latestPrices?: Record<string, number>,
): PaperAccountState {
  const state = createStatelessPaperState();
  state.killSwitchActive = true;
  state.killSwitchReason = reason;
  return state;
}

/** @deprecated Use `evaluatePaperBotsForSymbolForUser(userId, input)` backed by PostgreSQL. */
export function evaluatePaperBotsForSymbol(_input: {
  symbol: string;
  timeframe: Timeframe;
  bars: OHLCVBar[];
  livePrice?: number;
}): PaperAccountState {
  return createStatelessPaperState();
}

/**
 * @deprecated Replaced by 24/7 PostgreSQL worker (`server/workers/forwardTestWorker.ts`).
 * Kept as a no-op so legacy boot code continues to compile cleanly.
 */
export function startPaperBotDaemon(_intervalMs = 10_000): void {
  // no-op: background forward-test worker runs against PostgreSQL
}

/** @deprecated See `startPaperBotDaemon`. */
export function stopPaperBotDaemon(): void {
  // no-op
}
