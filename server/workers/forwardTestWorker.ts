import { and, eq } from 'drizzle-orm';
import type { OrderSide } from '../../shared/executionTypes.js';
import {
  MARKET_TICKS_CHANNEL,
  type CanonicalTick,
  type MarketTickBusEvent,
} from '../../shared/marketDataTypes.js';
import { evaluateBarDecision } from '../../shared/strategyEngine.js';
import type { OHLCVBar, StrategyRuleSpec } from '../../shared/types.js';
import {
  getCacheBus,
  type BusUnsubscribe,
  type CacheBus,
} from '../cache/redisBus.js';
import { getDb, type AppDb } from '../db/client.js';
import {
  positions,
  strategyScripts,
  tradingAccounts,
  tradingBots,
} from '../db/schema.js';
import {
  canonicalExecutionSymbol,
  markBotEvaluated,
  submitOrder,
  triggerPendingOrdersOnTick,
  type TriggerPendingOrdersResult,
} from '../execution/executionService.js';
import { queryOhlcvBars } from '../market/ohlcvStore.js';
import { logger } from '../middleware/logger.js';

// ============================================================================
// Constants & Types
// ============================================================================

export const DEFAULT_BOT_SWEEP_INTERVAL_MS = 10_000;
const MIN_BOT_STRATEGY_BARS = 5;

export interface ForwardTestWorkerOptions {
  db?: AppDb;
  cacheBus?: CacheBus;
  /** Interval for periodic bot evaluation sweep (ms). 0 disables timer. */
  botSweepIntervalMs?: number;
  /** Clock provider for deterministic testing. */
  nowFn?: () => number;
}

export interface BotEvaluationOutcome {
  botId: string;
  userId: string;
  symbol: string;
  timeframe: string;
  status:
    | 'order_submitted'
    | 'idempotent_replay'
    | 'hold'
    | 'skipped_kill_switch'
    | 'skipped_live_mode'
    | 'skipped_no_bars'
    | 'skipped_no_spec'
    | 'skipped_already_evaluated'
    | 'error';
  orderId?: string;
  side?: OrderSide;
  barTime?: number;
  reason?: string;
}

export interface ForwardTestWorkerHealth {
  running: boolean;
  subscribed: boolean;
  ticksProcessed: number;
  pendingOrdersTriggered: number;
  botSweepsCompleted: number;
  botsEvaluated: number;
  botOrdersSubmitted: number;
  lastTickAt: string | null;
  lastBotSweepAt: string | null;
  lastError: string | null;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function isStrategyRuleSpec(value: unknown): value is StrategyRuleSpec {
  if (!isPlainRecord(value)) return false;
  return (
    typeof value.name === 'string' &&
    typeof value.symbol === 'string' &&
    isPlainRecord(value.entryLong) &&
    isPlainRecord(value.execution) &&
    isPlainRecord(value.risk)
  );
}

function readPositiveNumber(val: unknown): number | null {
  const n = typeof val === 'number' ? val : typeof val === 'string' ? Number(val) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

export function buildBotIdempotencyKey(
  botId: string,
  barTime: number,
  side: OrderSide,
): string {
  return `bot:${botId}:${barTime}:${side}`;
}

// ============================================================================
// 24/7 Forward-Testing & Bot Execution Worker
// ============================================================================

export class ForwardTestWorker {
  private readonly db: AppDb;
  private readonly cacheBus: CacheBus;
  private readonly botSweepIntervalMs: number;
  private readonly nowFn: () => number;

  private running = false;
  private subscribed = false;
  private unsubscribeTicks: BusUnsubscribe | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private botSweepActive = false;
  private inFlight = new Set<Promise<unknown>>();

  private ticksProcessed = 0;
  private pendingOrdersTriggered = 0;
  private botSweepsCompleted = 0;
  private botsEvaluated = 0;
  private botOrdersSubmitted = 0;
  private lastTickAt: number | null = null;
  private lastBotSweepAt: number | null = null;
  private lastError: string | null = null;

  constructor(options?: ForwardTestWorkerOptions) {
    this.db = options?.db ?? getDb();
    this.cacheBus = options?.cacheBus ?? getCacheBus();
    this.botSweepIntervalMs =
      options?.botSweepIntervalMs ?? DEFAULT_BOT_SWEEP_INTERVAL_MS;
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    this.unsubscribeTicks = await this.cacheBus.subscribe(
      MARKET_TICKS_CHANNEL,
      (rawMessage) => {
        if (!this.running) return;
        let parsed: MarketTickBusEvent | CanonicalTick | null = null;
        try {
          parsed = JSON.parse(rawMessage) as MarketTickBusEvent | CanonicalTick;
        } catch {
          return;
        }
        const tick =
          parsed && 'type' in parsed && parsed.type === 'tick' && parsed.tick
            ? parsed.tick
            : parsed && 'symbol' in parsed && 'price' in parsed
              ? (parsed as CanonicalTick)
              : null;
        if (!tick) return;

        this.track(
          this.handleTick(tick).catch((err) => {
            this.lastError = err instanceof Error ? err.message : String(err);
            logger.error(
              { err, symbol: tick.symbol },
              'ForwardTestWorker tick trigger error',
            );
          }),
        );
      },
    );
    this.subscribed = true;

    if (this.botSweepIntervalMs > 0) {
      this.sweepTimer = setInterval(() => {
        if (!this.running || this.botSweepActive) return;
        this.track(
          this.runBotSweep().catch((err) => {
            this.lastError = err instanceof Error ? err.message : String(err);
            logger.error({ err }, 'ForwardTestWorker bot sweep error');
          }),
        );
      }, this.botSweepIntervalMs);
      this.sweepTimer.unref?.();
    }
  }

  async stop(): Promise<void> {
    if (!this.running && !this.subscribed && !this.sweepTimer) return;
    this.running = false;

    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }

    if (this.unsubscribeTicks) {
      const unsub = this.unsubscribeTicks;
      this.unsubscribeTicks = null;
      this.subscribed = false;
      try {
        await unsub();
      } catch {
        // Ignore unsubscribe error on shutdown
      }
    }

    if (this.inFlight.size > 0) {
      await Promise.allSettled(Array.from(this.inFlight));
    }
  }

  getHealth(): ForwardTestWorkerHealth {
    return {
      running: this.running,
      subscribed: this.subscribed,
      ticksProcessed: this.ticksProcessed,
      pendingOrdersTriggered: this.pendingOrdersTriggered,
      botSweepsCompleted: this.botSweepsCompleted,
      botsEvaluated: this.botsEvaluated,
      botOrdersSubmitted: this.botOrdersSubmitted,
      lastTickAt: this.lastTickAt ? new Date(this.lastTickAt).toISOString() : null,
      lastBotSweepAt: this.lastBotSweepAt
        ? new Date(this.lastBotSweepAt).toISOString()
        : null,
      lastError: this.lastError,
    };
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    this.inFlight.add(promise);
    void promise.finally(() => {
      this.inFlight.delete(promise);
    });
    return promise;
  }

  /**
   * Processes a live market tick against ALL working paper limit, stop, stop_limit,
   * and bracket SL/TP orders across all tenants independently of open browser tabs.
   */
  async handleTick(tick: CanonicalTick): Promise<TriggerPendingOrdersResult | null> {
    this.ticksProcessed += 1;
    this.lastTickAt = this.nowFn();

    if (!Number.isFinite(tick.price) || tick.price <= 0 || tick.feedStatus === 'unavailable') {
      return null;
    }

    const result = await triggerPendingOrdersOnTick(
      {
        symbol: tick.symbol,
        price: tick.price,
        bid: tick.bid,
        ask: tick.ask,
        timestamp: tick.timestamp,
      },
      {
        db: this.db,
        cacheBus: this.cacheBus,
      },
    );

    if (result.filled.length > 0) {
      this.pendingOrdersTriggered += result.filled.length;
    }

    return result;
  }

  /**
   * Evaluates every `'running'` trading bot in PostgreSQL against persisted `ohlcv_bars`
   * (zero fake prices), strictly respecting each account's Kill Switch and using
   * deterministic bucketed idempotency keys (`bot:<botId>:<barTime>:<side>`).
   */
  async runBotSweep(): Promise<BotEvaluationOutcome[]> {
    if (this.botSweepActive) return [];
    this.botSweepActive = true;

    try {
      const runningRows = await this.db
        .select({
          bot: tradingBots,
          account: tradingAccounts,
        })
        .from(tradingBots)
        .innerJoin(tradingAccounts, eq(tradingBots.accountId, tradingAccounts.id))
        .where(eq(tradingBots.status, 'running'));

      const outcomes: BotEvaluationOutcome[] = [];

      for (const { bot, account } of runningRows) {
        this.botsEvaluated += 1;

        if (account.killSwitchEngaged) {
          outcomes.push({
            botId: bot.id,
            userId: bot.userId,
            symbol: bot.symbol,
            timeframe: bot.timeframe,
            status: 'skipped_kill_switch',
            reason: account.killSwitchReason ?? 'Account Kill Switch is engaged.',
          });
          continue;
        }

        // Autonomous server bots never submit unconfirmed live broker orders
        if (account.mode === 'live') {
          outcomes.push({
            botId: bot.id,
            userId: bot.userId,
            symbol: bot.symbol,
            timeframe: bot.timeframe,
            status: 'skipped_live_mode',
            reason: 'Autonomous background bots require paper execution mode.',
          });
          continue;
        }

        const outcome = await this.evaluateSingleBot(bot, account);
        outcomes.push(outcome);
      }

      this.botSweepsCompleted += 1;
      this.lastBotSweepAt = this.nowFn();
      return outcomes;
    } finally {
      this.botSweepActive = false;
    }
  }

  private async resolveStrategySpec(
    bot: typeof tradingBots.$inferSelect,
  ): Promise<StrategyRuleSpec | null> {
    const cfg = isPlainRecord(bot.config) ? bot.config : {};
    if (isStrategyRuleSpec(cfg.spec)) {
      return cfg.spec;
    }

    if (bot.strategyId) {
      const [script] = await this.db
        .select()
        .from(strategyScripts)
        .where(
          and(
            eq(strategyScripts.id, bot.strategyId),
            eq(strategyScripts.userId, bot.userId),
          ),
        )
        .limit(1);
      if (script && isPlainRecord(script.config)) {
        if (isStrategyRuleSpec(script.config.spec)) {
          return script.config.spec;
        }
        if (isStrategyRuleSpec(script.config)) {
          return script.config;
        }
      }
    }

    return null;
  }

  private async evaluateSingleBot(
    bot: typeof tradingBots.$inferSelect,
    account: typeof tradingAccounts.$inferSelect,
  ): Promise<BotEvaluationOutcome> {
    const sym = canonicalExecutionSymbol(bot.symbol);
    const spec = await this.resolveStrategySpec(bot);
    if (!spec) {
      return {
        botId: bot.id,
        userId: bot.userId,
        symbol: sym,
        timeframe: bot.timeframe,
        status: 'skipped_no_spec',
        reason: 'Bot config does not contain a compiled StrategyRuleSpec.',
      };
    }

    // Strict truthfulness: read persisted PostgreSQL ohlcv_bars only, never fabricate bars/prices
    const queried = await queryOhlcvBars(sym, bot.timeframe, { limit: 250 }, this.db);
    if (queried.bars.length < MIN_BOT_STRATEGY_BARS) {
      return {
        botId: bot.id,
        userId: bot.userId,
        symbol: sym,
        timeframe: bot.timeframe,
        status: 'skipped_no_bars',
        reason: `Insufficient persisted OHLCV bars (${queried.bars.length}/${MIN_BOT_STRATEGY_BARS}).`,
      };
    }

    const bars: OHLCVBar[] = queried.bars;
    const lastBar = bars[bars.length - 1];
    const cfg = isPlainRecord(bot.config) ? bot.config : {};
    const prevBarTime = readPositiveNumber(cfg.lastEvaluatedBarTime);

    if (prevBarTime !== null && prevBarTime === lastBar.time) {
      return {
        botId: bot.id,
        userId: bot.userId,
        symbol: sym,
        timeframe: bot.timeframe,
        status: 'skipped_already_evaluated',
        barTime: lastBar.time,
      };
    }

    const decision = evaluateBarDecision(bars, spec, bars.length - 1);

    // Inspect existing account position for this symbol
    const [existingPos] = await this.db
      .select()
      .from(positions)
      .where(and(eq(positions.accountId, bot.accountId), eq(positions.symbol, sym)))
      .limit(1);

    let sideToSubmit: OrderSide | null = null;
    let qtyToSubmit = 0;
    let stopLoss: number | undefined;
    let takeProfit: number | undefined;

    if (existingPos && existingPos.qty > 0) {
      if (
        existingPos.side === 'long' &&
        (decision.exitLongPassed || decision.entryShortPassed)
      ) {
        sideToSubmit = 'sell';
        qtyToSubmit = existingPos.qty;
      } else if (
        existingPos.side === 'short' &&
        (decision.exitShortPassed || decision.entryLongPassed)
      ) {
        sideToSubmit = 'buy';
        qtyToSubmit = existingPos.qty;
      }
    } else if (decision.entryLongPassed || decision.entryShortPassed) {
      sideToSubmit = decision.entryLongPassed ? 'buy' : 'sell';

      const explicitQty = readPositiveNumber(cfg.qty);
      if (explicitQty !== null) {
        qtyToSubmit = explicitQty;
      } else {
        const equityBase = Math.max(100, account.equity || account.cashBalance || 10_000);
        const pctCap = Math.min(
          spec.risk.maxPositionPct > 0 ? spec.risk.maxPositionPct : 10,
          Math.max(1, account.maxPositionPct * 0.9),
        );
        const targetNotional =
          readPositiveNumber(cfg.notionalUsd) ?? (equityBase * pctCap) / 100;
        qtyToSubmit = round6(targetNotional / lastBar.close);
      }

      const slPct = readPositiveNumber(spec.risk.stopLossPct);
      const tpPct = readPositiveNumber(spec.risk.takeProfitPct);
      if (sideToSubmit === 'buy') {
        if (slPct !== null) stopLoss = round6(lastBar.close * (1 - slPct / 100));
        if (tpPct !== null) takeProfit = round6(lastBar.close * (1 + tpPct / 100));
      } else {
        if (slPct !== null) stopLoss = round6(lastBar.close * (1 + slPct / 100));
        if (tpPct !== null) takeProfit = round6(lastBar.close * (1 - tpPct / 100));
      }
    }

    if (!sideToSubmit || !Number.isFinite(qtyToSubmit) || qtyToSubmit <= 0) {
      await markBotEvaluated(
        bot.userId,
        bot.id,
        {
          lastEvaluatedBarTime: lastBar.time,
          lastDecision: decision.actionTaken,
          lastReason: decision.reason,
        },
        { db: this.db },
      );
      return {
        botId: bot.id,
        userId: bot.userId,
        symbol: sym,
        timeframe: bot.timeframe,
        status: 'hold',
        barTime: lastBar.time,
        reason: decision.reason,
      };
    }

    const idempotencyKey = buildBotIdempotencyKey(bot.id, lastBar.time, sideToSubmit);

    try {
      const result = await submitOrder(
        bot.userId,
        {
          accountId: bot.accountId,
          idempotencyKey,
          symbol: sym,
          side: sideToSubmit,
          orderType: 'market',
          qty: qtyToSubmit,
          ...(stopLoss !== undefined ? { stopLoss } : {}),
          ...(takeProfit !== undefined ? { takeProfit } : {}),
          referencePrice: lastBar.close,
        },
        {
          db: this.db,
          cacheBus: this.cacheBus,
          actor: 'worker',
        },
      );

      if (!result.idempotentReplay && result.order.status !== 'rejected') {
        this.botOrdersSubmitted += 1;
      }

      await markBotEvaluated(
        bot.userId,
        bot.id,
        {
          lastEvaluatedBarTime: lastBar.time,
          lastDecision: decision.actionTaken,
          lastReason: decision.reason,
          lastOrderId: result.order.id,
          lastOrderStatus: result.order.status,
        },
        { db: this.db },
      );

      return {
        botId: bot.id,
        userId: bot.userId,
        symbol: sym,
        timeframe: bot.timeframe,
        status: result.idempotentReplay ? 'idempotent_replay' : 'order_submitted',
        orderId: result.order.id,
        side: sideToSubmit,
        barTime: lastBar.time,
        reason: decision.reason,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.lastError = message;
      logger.warn(
        { err, botId: bot.id, symbol: sym, side: sideToSubmit },
        'ForwardTestWorker failed to submit bot order',
      );
      await markBotEvaluated(
        bot.userId,
        bot.id,
        {
          lastEvaluatedBarTime: lastBar.time,
          lastDecision: decision.actionTaken,
          lastError: message,
        },
        { db: this.db },
      ).catch(() => {});

      return {
        botId: bot.id,
        userId: bot.userId,
        symbol: sym,
        timeframe: bot.timeframe,
        status: 'error',
        side: sideToSubmit,
        barTime: lastBar.time,
        reason: message,
      };
    }
  }
}
