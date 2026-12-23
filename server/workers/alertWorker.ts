import { alertDeliverySeconds, startTimer } from '../observability/metrics.js';
import crypto from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import {
  USER_NOTIFICATIONS_CHANNEL_PREFIX,
  userNotificationsChannel,
} from '../../shared/executionTypes.js';
import {
  classifyVolatilityCluster,
} from '../../shared/heatmapAnalytics.js';
import {
  MARKET_TICKS_CHANNEL,
  QUOTE_CACHE_PREFIX,
  type CanonicalTick,
  type MarketTickBusEvent,
} from '../../shared/marketDataTypes.js';
import { evaluateBarDecision } from '../../shared/strategyEngine.js';
import type {
  HeatmapInstrument,
  OHLCVBar,
  StrategyRuleSpec,
  VolatilityClusterLevel,
} from '../../shared/types.js';
import {
  getCacheBus,
  type BusUnsubscribe,
  type CacheBus,
} from '../cache/redisBus.js';
import { getDb, type AppDb } from '../db/client.js';
import {
  alertEvents,
  alerts,
  heatmapSnapshots,
  strategyScripts,
  type Alert as AlertRow,
} from '../db/schema.js';
import { normalizeSymbol } from '../market/catalog.js';
import {
  computeRolling30dRealizedVol,
  queryOhlcvBars,
} from '../market/ohlcvStore.js';
import { logger } from '../middleware/logger.js';
import {
  assertPublicHttpsUrl,
  ssrfSafeFetch,
  SsrfBlockedError,
  type AssertPublicHttpsOptions,
} from '../security/ssrf.js';
import { HEATMAP_CACHE_KEY_PREFIX } from '../services/marketData.js';

// ============================================================================
// Constants & Types
// ============================================================================

export { USER_NOTIFICATIONS_CHANNEL_PREFIX, userNotificationsChannel };
export const ALERT_LOCK_KEY_PREFIX = 'alert:lock:';
export const DEFAULT_WEBHOOK_TIMEOUT_MS = 5_000;
export const DEFAULT_SWEEP_INTERVAL_MS = 15_000;
export const DEFAULT_DEDUP_LOCK_SECONDS = 15;

export function alertDedupLockKey(alertId: string): string {
  return `${ALERT_LOCK_KEY_PREFIX}${alertId}`;
}

export type ChannelDeliveryStatus =
  | 'delivered'
  | 'blocked_ssrf'
  | 'failed'
  | 'queued_no_smtp';

export interface ChannelDeliveryResult {
  channel: 'in_app' | 'webhook' | 'email';
  status: ChannelDeliveryStatus;
  target?: string;
  httpStatus?: number;
  code?: string;
  error?: string;
}

export interface UserNotificationEvent {
  id: string;
  category?: 'alert' | 'execution' | 'worker';
  type:
    | 'alert_triggered'
    | 'order_update'
    | 'order_filled'
    | 'order_rejected'
    | 'order_cancelled'
    | 'order_open'
    | 'kill_switch'
    | 'kill_switch_engaged'
    | 'kill_switch_reset'
    | 'risk_limits_updated'
    | 'broker_mode_changed'
    | 'bot_event';
  userId: string;
  symbol?: string;
  title: string;
  message: string;
  severity: 'info' | 'warning' | 'critical' | 'success';
  deliveryStatus?: string;
  createdAt: string;
  data: Record<string, unknown>;
}

export interface AlertTriggerResult {
  alertId: string;
  eventId: string;
  userId: string;
  symbol: string;
  kind: AlertRow['kind'];
  message: string;
  deliveryStatus: string;
  deliveries: ChannelDeliveryResult[];
  triggeredAt: string;
}

export interface AlertWorkerHealth {
  running: boolean;
  subscribed: boolean;
  ticksProcessed: number;
  alertsTriggered: number;
  sweepsCompleted: number;
  lastTickAt: string | null;
  lastSweepAt: string | null;
  lastError: string | null;
}

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<{
  ok: boolean;
  status: number;
  statusText?: string;
  text?: () => Promise<string>;
}>;

export interface AlertWorkerOptions {
  db?: AppDb;
  cacheBus?: CacheBus;
  /** Interval for periodic volatility_cluster & strategy_signal sweeps (ms). 0 disables timer. */
  sweepIntervalMs?: number;
  /** Outbound webhook HTTP timeout (ms). Default 5_000. */
  webhookTimeoutMs?: number;
  /** Minimum short dedup lock TTL (seconds) in CacheBus to prevent multi-instance double-fire. */
  dedupLockSeconds?: number;
  /** Injectable fetch implementation for deterministic unit/integration tests. */
  fetchFn?: FetchLike;
  /** Optional SSRF validation options (e.g. custom DNS lookup in tests). */
  ssrfOptions?: AssertPublicHttpsOptions;
  /** Optional SMTP/email webhook relay URL (defaults to process.env.ALERT_EMAIL_WEBHOOK_URL). */
  emailWebhookUrl?: string;
  /** Optional clock provider for deterministic cooldown tests. */
  nowFn?: () => number;
}

interface ParsedChannels {
  inApp: boolean;
  webhooks: Array<{ url: string; headers?: Record<string, string>; label?: string }>;
  email: { enabled: boolean; to?: string } | null;
}

interface VolatilityEvalInput {
  symbol: string;
  price: number;
  volatilityRatio: number;
  volatilityCluster: VolatilityClusterLevel;
  realizedVolPct?: number;
  baselineVolPct?: number;
  changePercent?: number;
  source: 'heatmap_snapshot' | 'heatmap_cache' | 'live_tick';
}

// ============================================================================
// Pure Evaluation & Channel Parsing Helpers
// ============================================================================

function canonicalSymbol(raw: string): string {
  return normalizeSymbol(raw) ?? raw.trim().toUpperCase();
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function readFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function parseAlertChannels(rawChannels: unknown): ParsedChannels {
  const result: ParsedChannels = {
    inApp: false,
    webhooks: [],
    email: null,
  };

  if (!Array.isArray(rawChannels) || rawChannels.length === 0) {
    result.inApp = true;
    return result;
  }

  for (const entry of rawChannels) {
    if (typeof entry === 'string') {
      const trimmed = entry.trim();
      if (!trimmed) continue;
      const lower = trimmed.toLowerCase();
      if (lower === 'in_app' || lower === 'toast' || lower === 'sound' || lower === 'push') {
        result.inApp = true;
        continue;
      }
      if (lower === 'email') {
        result.email = { enabled: true };
        continue;
      }
      if (lower.startsWith('webhook:')) {
        const url = trimmed.slice('webhook:'.length).trim();
        if (url) result.webhooks.push({ url });
        continue;
      }
      if (trimmed.includes('://')) {
        result.webhooks.push({ url: trimmed });
      }
      continue;
    }

    if (isPlainRecord(entry)) {
      const type = String(entry.type ?? entry.kind ?? entry.channel ?? '').trim().toLowerCase();
      if (type === 'in_app' || type === 'toast' || type === 'sound' || type === 'push') {
        result.inApp = true;
        continue;
      }
      if (type === 'email') {
        result.email = {
          enabled: true,
          to: typeof entry.to === 'string' ? entry.to.trim() : undefined,
        };
        continue;
      }

      const rawUrl =
        entry.url ??
        entry.webhookUrl ??
        entry.webhook_url ??
        entry.endpoint ??
        entry.targetUrl ??
        entry.callbackUrl;
      if (typeof rawUrl === 'string' && rawUrl.trim() !== '') {
        const customHeaders: Record<string, string> = {};
        if (isPlainRecord(entry.headers)) {
          for (const [k, v] of Object.entries(entry.headers)) {
            if (typeof v === 'string' && !/^host$|^content-length$/i.test(k)) {
              customHeaders[k] = v;
            }
          }
        }
        result.webhooks.push({
          url: rawUrl.trim(),
          ...(Object.keys(customHeaders).length > 0 ? { headers: customHeaders } : {}),
          ...(typeof entry.label === 'string' ? { label: entry.label } : {}),
        });
      }
    }
  }

  return result;
}

function evaluatePriceAlertCondition(
  alert: AlertRow,
  tick: CanonicalTick,
): { matched: boolean; message: string; details: Record<string, unknown> } | null {
  if (!Number.isFinite(tick.price) || tick.price <= 0 || tick.feedStatus === 'unavailable') {
    return null;
  }

  const cond = isPlainRecord(alert.condition) ? alert.condition : {};
  const target =
    readFiniteNumber(cond.targetPrice) ??
    readFiniteNumber(cond.price) ??
    readFiniteNumber(cond.threshold);
  if (target === null || target <= 0) {
    return null;
  }

  const note = typeof cond.note === 'string' && cond.note.trim() ? ` — ${cond.note.trim()}` : '';

  if (alert.kind === 'price_above' && tick.price >= target) {
    return {
      matched: true,
      message: `${alert.symbol} crossed above ${target} (live ${tick.price})${note}`,
      details: {
        kind: alert.kind,
        targetPrice: target,
        triggeredPrice: tick.price,
        provider: tick.provider,
        feedStatus: tick.feedStatus,
        tickTimestamp: tick.timestamp,
      },
    };
  }

  if (alert.kind === 'price_below' && tick.price <= target) {
    return {
      matched: true,
      message: `${alert.symbol} crossed below ${target} (live ${tick.price})${note}`,
      details: {
        kind: alert.kind,
        targetPrice: target,
        triggeredPrice: tick.price,
        provider: tick.provider,
        feedStatus: tick.feedStatus,
        tickTimestamp: tick.timestamp,
      },
    };
  }

  return null;
}

function evaluateVolatilityClusterCondition(
  alert: AlertRow,
  vol: VolatilityEvalInput,
): { matched: boolean; message: string; details: Record<string, unknown> } | null {
  if (!Number.isFinite(vol.volatilityRatio) || vol.volatilityRatio <= 0) {
    return null;
  }

  const cond = isPlainRecord(alert.condition) ? alert.condition : {};
  const threshold =
    readFiniteNumber(cond.threshold) ??
    readFiniteNumber(cond.volatilityRatio) ??
    readFiniteNumber(cond.zScore) ??
    readFiniteNumber(cond.minRatio);

  const allowedClusters = Array.isArray(cond.clusters)
    ? cond.clusters.map((c) => String(c).toLowerCase())
    : typeof cond.cluster === 'string'
      ? [cond.cluster.toLowerCase()]
      : null;

  let matched = false;
  if (allowedClusters && allowedClusters.length > 0) {
    matched = allowedClusters.includes(vol.volatilityCluster.toLowerCase());
    if (threshold !== null && threshold > 0) {
      matched = matched || vol.volatilityRatio >= threshold;
    }
  } else if (threshold !== null && threshold > 0) {
    matched = vol.volatilityRatio >= threshold;
  } else {
    matched =
      vol.volatilityCluster === 'elevated' || vol.volatilityCluster === 'extreme';
  }

  if (!matched) return null;

  const note = typeof cond.note === 'string' && cond.note.trim() ? ` — ${cond.note.trim()}` : '';
  const thresholdLabel = threshold !== null ? ` (threshold ≥ ${threshold.toFixed(2)}×)` : '';

  return {
    matched: true,
    message: `${alert.symbol} entered ${vol.volatilityCluster.toUpperCase()} volatility cluster (${vol.volatilityRatio.toFixed(2)}× baseline)${thresholdLabel}${note}`,
    details: {
      kind: 'volatility_cluster',
      volatilityRatio: vol.volatilityRatio,
      volatilityCluster: vol.volatilityCluster,
      threshold,
      price: vol.price,
      realizedVolPct: vol.realizedVolPct,
      baselineVolPct: vol.baselineVolPct,
      changePercent: vol.changePercent,
      source: vol.source,
    },
  };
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

function summarizeDeliveryStatus(deliveries: readonly ChannelDeliveryResult[]): string {
  if (deliveries.length === 0) return 'delivered';

  const statuses = new Set(deliveries.map((d) => d.status));
  const external = deliveries.filter((d) => d.channel !== 'in_app');

  if (statuses.size === 1) {
    return deliveries[0].status;
  }

  if (external.some((d) => d.status === 'blocked_ssrf')) {
    return deliveries.some((d) => d.status === 'delivered')
      ? 'partial:blocked_ssrf'
      : 'blocked_ssrf';
  }
  if (external.some((d) => d.status === 'failed')) {
    return deliveries.some((d) => d.status === 'delivered') ? 'partial:failed' : 'failed';
  }
  if (external.some((d) => d.status === 'queued_no_smtp')) {
    return deliveries.some((d) => d.status === 'delivered')
      ? 'partial:queued_no_smtp'
      : 'queued_no_smtp';
  }
  return 'delivered';
}

function isWithinCooldown(
  lastTriggeredAt: Date | null | undefined,
  cooldownSeconds: number,
  nowMs: number,
): boolean {
  if (!lastTriggeredAt) return false;
  if (!Number.isFinite(cooldownSeconds) || cooldownSeconds <= 0) return false;
  const elapsedMs = nowMs - lastTriggeredAt.getTime();
  return elapsedMs < cooldownSeconds * 1000;
}

// ============================================================================
// 24/7 Server-Side Alert Worker
// ============================================================================

export class AlertWorker {
  private readonly db: AppDb;
  private readonly cacheBus: CacheBus;
  private readonly sweepIntervalMs: number;
  private readonly webhookTimeoutMs: number;
  private readonly dedupLockSeconds: number;
  private readonly fetchFn: FetchLike;
  private readonly ssrfOptions?: AssertPublicHttpsOptions;
  private readonly emailWebhookUrl?: string;
  private readonly nowFn: () => number;

  private running = false;
  private subscribed = false;
  private unsubscribeTicks: BusUnsubscribe | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private inFlight = new Set<Promise<unknown>>();

  private ticksProcessed = 0;
  private alertsTriggered = 0;
  private sweepsCompleted = 0;
  private lastTickAt: number | null = null;
  private lastSweepAt: number | null = null;
  private lastError: string | null = null;

  constructor(options?: AlertWorkerOptions) {
    this.db = options?.db ?? getDb();
    this.cacheBus = options?.cacheBus ?? getCacheBus();
    this.sweepIntervalMs = options?.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
    this.webhookTimeoutMs = options?.webhookTimeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS;
    this.dedupLockSeconds = options?.dedupLockSeconds ?? DEFAULT_DEDUP_LOCK_SECONDS;
    this.fetchFn =
      options?.fetchFn ??
      ((input, init) => ssrfSafeFetch(input as string | URL, init));
    this.ssrfOptions = options?.ssrfOptions;
    this.emailWebhookUrl = options?.emailWebhookUrl;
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
            logger.error({ err, symbol: tick.symbol }, 'AlertWorker tick evaluation error');
          }),
        );
      },
    );
    this.subscribed = true;

    if (this.sweepIntervalMs > 0) {
      this.sweepTimer = setInterval(() => {
        if (!this.running) return;
        this.track(
          this.runPeriodicSweep().catch((err) => {
            this.lastError = err instanceof Error ? err.message : String(err);
            logger.error({ err }, 'AlertWorker periodic sweep error');
          }),
        );
      }, this.sweepIntervalMs);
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

  getHealth(): AlertWorkerHealth {
    return {
      running: this.running,
      subscribed: this.subscribed,
      ticksProcessed: this.ticksProcessed,
      alertsTriggered: this.alertsTriggered,
      sweepsCompleted: this.sweepsCompleted,
      lastTickAt: this.lastTickAt ? new Date(this.lastTickAt).toISOString() : null,
      lastSweepAt: this.lastSweepAt ? new Date(this.lastSweepAt).toISOString() : null,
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
   * Evaluates active price_above / price_below alerts (and tick-level volatility spikes)
   * for the tick's symbol independently of any open browser tabs.
   */
  async handleTick(tick: CanonicalTick): Promise<AlertTriggerResult[]> {
    this.ticksProcessed += 1;
    this.lastTickAt = this.nowFn();

    if (!Number.isFinite(tick.price) || tick.price <= 0 || tick.feedStatus === 'unavailable') {
      return [];
    }

    const sym = canonicalSymbol(tick.symbol);
    const activeAlerts = await this.db
      .select()
      .from(alerts)
      .where(and(eq(alerts.active, true), eq(alerts.symbol, sym)));

    if (activeAlerts.length === 0) {
      return [];
    }

    const triggered: AlertTriggerResult[] = [];
    let computedTickVol: VolatilityEvalInput | null | undefined;

    for (const alert of activeAlerts) {
      if (alert.kind === 'price_above' || alert.kind === 'price_below') {
        const evalRes = evaluatePriceAlertCondition(alert, tick);
        if (!evalRes) continue;
        const result = await this.tryTriggerAlert(alert, evalRes.message, evalRes.details);
        if (result) triggered.push(result);
      } else if (alert.kind === 'volatility_cluster') {
        if (computedTickVol === undefined) {
          computedTickVol = await this.computeTickVolatility(sym, tick);
        }
        if (!computedTickVol) continue;
        const evalRes = evaluateVolatilityClusterCondition(alert, computedTickVol);
        if (!evalRes) continue;
        const result = await this.tryTriggerAlert(alert, evalRes.message, evalRes.details);
        if (result) triggered.push(result);
      }
    }

    return triggered;
  }

  /**
   * Runs both the volatility-cluster sweep and strategy-signal sweep.
   */
  async runPeriodicSweep(): Promise<AlertTriggerResult[]> {
    const [volResults, strategyResults] = await Promise.all([
      this.runVolatilitySweep(),
      this.runStrategySignalSweep(),
    ]);
    this.sweepsCompleted += 1;
    this.lastSweepAt = this.nowFn();
    return [...volResults, ...strategyResults];
  }

  /**
   * Evaluates all active `volatility_cluster` alerts against the latest persisted
   * `heatmapSnapshots` (and CacheBus heatmap/quotes when available).
   */
  async runVolatilitySweep(): Promise<AlertTriggerResult[]> {
    const activeVolAlerts = await this.db
      .select()
      .from(alerts)
      .where(and(eq(alerts.active, true), eq(alerts.kind, 'volatility_cluster')));

    if (activeVolAlerts.length === 0) {
      return [];
    }

    const volBySymbol = await this.loadVolatilityMapFromSnapshots();
    const triggered: AlertTriggerResult[] = [];

    for (const alert of activeVolAlerts) {
      const sym = canonicalSymbol(alert.symbol);
      let vol = volBySymbol.get(sym) ?? null;

      if (!vol) {
        const cachedTick = await this.cacheBus
          .getJson<CanonicalTick>(`${QUOTE_CACHE_PREFIX}${sym}`)
          .catch(() => null);
        if (cachedTick) {
          vol = await this.computeTickVolatility(sym, cachedTick);
        }
      }

      if (!vol) continue;
      const evalRes = evaluateVolatilityClusterCondition(alert, vol);
      if (!evalRes) continue;

      const result = await this.tryTriggerAlert(alert, evalRes.message, evalRes.details);
      if (result) triggered.push(result);
    }

    return triggered;
  }

  /**
   * Evaluates all active `strategy_signal` alerts against persisted OHLCV bars using
   * the deterministic zero-lookahead `shared/strategyEngine.ts`.
   */
  async runStrategySignalSweep(): Promise<AlertTriggerResult[]> {
    const activeStrategyAlerts = await this.db
      .select()
      .from(alerts)
      .where(and(eq(alerts.active, true), eq(alerts.kind, 'strategy_signal')));

    if (activeStrategyAlerts.length === 0) {
      return [];
    }

    const triggered: AlertTriggerResult[] = [];

    for (const alert of activeStrategyAlerts) {
      const cond = isPlainRecord(alert.condition) ? alert.condition : {};
      let spec: StrategyRuleSpec | null = isStrategyRuleSpec(cond.spec) ? cond.spec : null;

      if (!spec && typeof cond.strategyId === 'string' && cond.strategyId.trim()) {
        const [script] = await this.db
          .select()
          .from(strategyScripts)
          .where(
            and(
              eq(strategyScripts.id, cond.strategyId.trim()),
              eq(strategyScripts.userId, alert.userId),
            ),
          )
          .limit(1);
        if (script && isPlainRecord(script.config)) {
          if (isStrategyRuleSpec(script.config.spec)) {
            spec = script.config.spec;
          } else if (isStrategyRuleSpec(script.config)) {
            spec = script.config;
          }
        }
      }

      if (!spec) continue;

      const timeframe =
        typeof cond.timeframe === 'string' && cond.timeframe.trim()
          ? cond.timeframe.trim()
          : spec.timeframe || '15m';
      const sym = canonicalSymbol(alert.symbol);
      const queried = await queryOhlcvBars(sym, timeframe, { limit: 250 }, this.db);
      if (queried.bars.length < 5) continue;

      const bars: OHLCVBar[] = queried.bars;
      const decision = evaluateBarDecision(bars, spec, bars.length - 1);
      const desiredSignal =
        typeof cond.signal === 'string' ? cond.signal.trim().toLowerCase() : 'any';

      const matched =
        (desiredSignal === 'entry_long' && decision.entryLongPassed) ||
        (desiredSignal === 'exit_long' && decision.exitLongPassed) ||
        (desiredSignal === 'entry_short' && decision.entryShortPassed) ||
        (desiredSignal === 'exit_short' && decision.exitShortPassed) ||
        (desiredSignal === 'any' &&
          (decision.entryLongPassed ||
            decision.exitLongPassed ||
            decision.entryShortPassed ||
            decision.exitShortPassed));

      if (!matched) continue;

      const note =
        typeof cond.note === 'string' && cond.note.trim() ? ` — ${cond.note.trim()}` : '';
      const message = `${sym} (${timeframe}) strategy "${spec.name}" triggered ${decision.actionTaken} @ ${decision.close}${note}`;
      const result = await this.tryTriggerAlert(alert, message, {
        kind: 'strategy_signal',
        strategyName: spec.name,
        timeframe,
        barTime: decision.time,
        close: decision.close,
        actionTaken: decision.actionTaken,
        reason: decision.reason,
      });
      if (result) triggered.push(result);
    }

    return triggered;
  }

  private async loadVolatilityMapFromSnapshots(): Promise<Map<string, VolatilityEvalInput>> {
    const result = new Map<string, VolatilityEvalInput>();

    const ingestInstruments = (
      instruments: unknown,
      source: 'heatmap_snapshot' | 'heatmap_cache',
    ) => {
      if (!Array.isArray(instruments)) return;
      for (const raw of instruments) {
        if (!isPlainRecord(raw)) continue;
        const inst = raw as unknown as Partial<HeatmapInstrument>;
        if (typeof inst.symbol !== 'string' || !inst.symbol.trim()) continue;
        if (inst.hasLivePrice === false || inst.feedStatus === 'unavailable') continue;
        const ratio = readFiniteNumber(inst.volatilityRatio);
        if (ratio === null || ratio <= 0) continue;
        const sym = canonicalSymbol(inst.symbol);
        if (result.has(sym)) continue;
        const cluster =
          typeof inst.volatilityCluster === 'string'
            ? (inst.volatilityCluster as VolatilityClusterLevel)
            : classifyVolatilityCluster(ratio, 1).cluster;
        result.set(sym, {
          symbol: sym,
          price: readFiniteNumber(inst.price) ?? 0,
          volatilityRatio: ratio,
          volatilityCluster: cluster,
          realizedVolPct: readFiniteNumber(inst.realizedVolPct) ?? undefined,
          baselineVolPct: readFiniteNumber(inst.baselineVolPct) ?? undefined,
          changePercent: readFiniteNumber(inst.changePercent) ?? undefined,
          source,
        });
      }
    };

    // 1. Check Postgres heatmap_snapshots (latest persisted snapshot)
    try {
      const latestRows = await this.db
        .select({
          payload: heatmapSnapshots.payload,
        })
        .from(heatmapSnapshots)
        .orderBy(desc(heatmapSnapshots.capturedAt))
        .limit(3);

      for (const row of latestRows) {
        if (isPlainRecord(row.payload)) {
          ingestInstruments(row.payload.instruments, 'heatmap_snapshot');
        }
      }
    } catch {
      // Fall through to cache check
    }

    // 2. Also check CacheBus heatmap snapshot cache if fresher/present
    try {
      const cached = await this.cacheBus.getJson<{ instruments?: unknown[] }>(
        `${HEATMAP_CACHE_KEY_PREFIX}all`,
      );
      if (cached && Array.isArray(cached.instruments)) {
        ingestInstruments(cached.instruments, 'heatmap_cache');
      }
    } catch {
      // Ignore cache miss
    }

    return result;
  }

  private async computeTickVolatility(
    symbol: string,
    tick: CanonicalTick,
  ): Promise<VolatilityEvalInput | null> {
    if (!Number.isFinite(tick.price) || tick.price <= 0 || tick.feedStatus === 'unavailable') {
      return null;
    }

    const changeAbs =
      tick.changePercent !== undefined && Number.isFinite(tick.changePercent)
        ? Math.abs(tick.changePercent)
        : 0;
    const rangePct =
      tick.high !== undefined &&
      tick.low !== undefined &&
      Number.isFinite(tick.high) &&
      Number.isFinite(tick.low) &&
      tick.high > tick.low
        ? ((tick.high - tick.low) / tick.price) * 100
        : 0;

    const realizedVolPct = Math.max(changeAbs, rangePct);
    if (realizedVolPct <= 0) return null;

    const baseline = await computeRolling30dRealizedVol(symbol, this.db).catch(() => null);
    if (!baseline || baseline.source !== 'rolling_30d' || baseline.dailyVolPct <= 0) {
      return null;
    }

    const classified = classifyVolatilityCluster(realizedVolPct, baseline.dailyVolPct);
    return {
      symbol,
      price: tick.price,
      volatilityRatio: classified.ratio,
      volatilityCluster: classified.cluster,
      realizedVolPct,
      baselineVolPct: baseline.dailyVolPct,
      changePercent: tick.changePercent,
      source: 'live_tick',
    };
  }

  private async acquireDedupLock(alertId: string, cooldownSeconds: number): Promise<boolean> {
    const key = alertDedupLockKey(alertId);
    const lockTtl =
      cooldownSeconds > 0
        ? Math.max(2, Math.min(cooldownSeconds, this.dedupLockSeconds))
        : Math.max(2, Math.min(5, this.dedupLockSeconds));

    try {
      const existing = await this.cacheBus.get(key);
      if (existing !== null) {
        return false;
      }
      const res = await this.cacheBus.incrWithTtl(key, lockTtl);
      return res.count === 1;
    } catch {
      return false;
    }
  }

  private async tryTriggerAlert(
    alert: AlertRow,
    message: string,
    details: Record<string, unknown>,
  ): Promise<AlertTriggerResult | null> {
    const nowMs = this.nowFn();

    // 1. Fast cooldown check against loaded row
    if (isWithinCooldown(alert.lastTriggeredAt, alert.cooldownSeconds, nowMs)) {
      return null;
    }

    // 2. Distributed multi-instance deduplication lock in CacheBus (`alert:lock:<alertId>`)
    const lockAcquired = await this.acquireDedupLock(alert.id, alert.cooldownSeconds);
    if (!lockAcquired) {
      return null;
    }

    // 3. Re-verify fresh DB row to eliminate race if lock just expired after another replica committed
    const [freshAlert] = await this.db
      .select()
      .from(alerts)
      .where(and(eq(alerts.id, alert.id), eq(alerts.active, true)))
      .limit(1);

    if (!freshAlert) {
      return null;
    }
    if (isWithinCooldown(freshAlert.lastTriggeredAt, freshAlert.cooldownSeconds, nowMs)) {
      return null;
    }

    const deliveryElapsed = startTimer();
    const triggeredAt = new Date(nowMs);
    const triggeredAtIso = triggeredAt.toISOString();
    const parsedChannels = parseAlertChannels(freshAlert.channels);
    const deliveries: ChannelDeliveryResult[] = [];

    const eventPayloadBase: Record<string, unknown> = {
      event: 'alert.triggered',
      alertId: freshAlert.id,
      userId: freshAlert.userId,
      symbol: freshAlert.symbol,
      kind: freshAlert.kind,
      message,
      details,
      triggeredAt: triggeredAtIso,
    };

    // 4. Execute outbound webhook deliveries (with live SSRF validation + 5s timeout)
    for (const wh of parsedChannels.webhooks) {
      const whResult = await this.deliverWebhook(wh.url, eventPayloadBase, wh.headers);
      deliveries.push(whResult);
    }

    // 5. Execute email delivery (via configured relay or explicit 'queued_no_smtp')
    if (parsedChannels.email?.enabled) {
      const emailResult = await this.deliverEmail(
        eventPayloadBase,
        parsedChannels.email.to,
      );
      deliveries.push(emailResult);
    }

    // 6. Track in_app channel intent before computing aggregate delivery status
    if (parsedChannels.inApp) {
      deliveries.push({
        channel: 'in_app',
        status: 'delivered',
        target: userNotificationsChannel(freshAlert.userId),
      });
    }

    const deliveryStatus = summarizeDeliveryStatus(deliveries);
    alertDeliverySeconds.observe(deliveryElapsed(), { status: deliveryStatus.split(':')[0] });
    const persistedPayload: Record<string, unknown> = {
      ...details,
      deliveries,
      triggeredAt: triggeredAtIso,
    };

    // 7. Atomically record alertEvents row and bump alerts.lastTriggeredAt + alerts.triggerCount
    const createdEvent = await this.db.transaction(async (tx) => {
      const [inserted] = await tx
        .insert(alertEvents)
        .values({
          alertId: freshAlert.id,
          userId: freshAlert.userId,
          symbol: freshAlert.symbol,
          message,
          payload: persistedPayload,
          deliveryStatus,
        })
        .returning();

      await tx
        .update(alerts)
        .set({
          lastTriggeredAt: triggeredAt,
          triggerCount: sql`${alerts.triggerCount} + 1`,
          updatedAt: triggeredAt,
        })
        .where(eq(alerts.id, freshAlert.id));

      return inserted;
    });

    this.alertsTriggered += 1;

    // 8. Publish structured real-time notification to CacheBus `user:notifications:<userId>`
    if (parsedChannels.inApp) {
      const notification: UserNotificationEvent = {
        id: createdEvent.id,
        category: 'alert',
        type: 'alert_triggered',
        userId: freshAlert.userId,
        symbol: freshAlert.symbol,
        title: `${freshAlert.symbol} Alert Triggered`,
        message,
        severity:
          freshAlert.kind === 'volatility_cluster' ? 'warning' : 'info',
        deliveryStatus,
        createdAt: triggeredAtIso,
        data: {
          alertId: freshAlert.id,
          eventId: createdEvent.id,
          kind: freshAlert.kind,
          details,
          deliveries,
        },
      };

      try {
        await this.cacheBus.publishJson(
          userNotificationsChannel(freshAlert.userId),
          notification,
        );
      } catch (err) {
        logger.warn(
          { err, userId: freshAlert.userId, alertId: freshAlert.id },
          'Failed to publish in-app alert notification to CacheBus',
        );
      }
    }

    return {
      alertId: freshAlert.id,
      eventId: createdEvent.id,
      userId: freshAlert.userId,
      symbol: freshAlert.symbol,
      kind: freshAlert.kind,
      message,
      deliveryStatus,
      deliveries,
      triggeredAt: triggeredAtIso,
    };
  }

  private async deliverWebhook(
    rawUrl: string,
    payload: Record<string, unknown>,
    customHeaders?: Record<string, string>,
  ): Promise<ChannelDeliveryResult> {
    let verifiedUrl: string;
    try {
      const verified = await assertPublicHttpsUrl(rawUrl, this.ssrfOptions);
      verifiedUrl = verified.normalized;
    } catch (err) {
      const code = err instanceof SsrfBlockedError ? err.code : 'SSRF_BLOCKED';
      const msg = err instanceof Error ? err.message : 'Webhook URL failed SSRF validation.';
      return {
        channel: 'webhook',
        status: 'blocked_ssrf',
        target: rawUrl,
        code,
        error: msg,
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.webhookTimeoutMs);
    timer.unref?.();

    try {
      const response = await this.fetchFn(verifiedUrl, {
        method: 'POST',
        headers: {
          ...(customHeaders ?? {}),
          'Content-Type': 'application/json',
          'X-TV-Ultra-Event': 'alert.triggered',
          'X-TV-Ultra-Delivery': crypto.randomUUID(),
          'User-Agent': 'TV-Ultra-AlertWorker/1.0',
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
        redirect: 'error',
      });

      if (response.ok) {
        return {
          channel: 'webhook',
          status: 'delivered',
          target: verifiedUrl,
          httpStatus: response.status,
        };
      }

      return {
        channel: 'webhook',
        status: 'failed',
        target: verifiedUrl,
        httpStatus: response.status,
        error: `Webhook returned HTTP ${response.status}`,
      };
    } catch (err) {
      const isAbort = err instanceof Error && err.name === 'AbortError';
      return {
        channel: 'webhook',
        status: 'failed',
        target: verifiedUrl,
        code: isAbort ? 'TIMEOUT' : 'NETWORK_ERROR',
        error: isAbort
          ? `Webhook timed out after ${this.webhookTimeoutMs}ms`
          : err instanceof Error
            ? err.message
            : 'Webhook request failed',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private async deliverEmail(
    payload: Record<string, unknown>,
    recipient?: string,
  ): Promise<ChannelDeliveryResult> {
    const relayUrl = (
      this.emailWebhookUrl ??
      process.env.ALERT_EMAIL_WEBHOOK_URL ??
      ''
    ).trim();

    if (!relayUrl) {
      return {
        channel: 'email',
        status: 'queued_no_smtp',
        ...(recipient ? { target: recipient } : {}),
        error: 'No SMTP or email relay configured (set ALERT_EMAIL_WEBHOOK_URL).',
      };
    }

    let verifiedUrl: string;
    try {
      const verified = await assertPublicHttpsUrl(relayUrl, this.ssrfOptions);
      verifiedUrl = verified.normalized;
    } catch (err) {
      return {
        channel: 'email',
        status: 'blocked_ssrf',
        target: relayUrl,
        code: err instanceof SsrfBlockedError ? err.code : 'SSRF_BLOCKED',
        error: err instanceof Error ? err.message : 'Email relay URL blocked by SSRF policy.',
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.webhookTimeoutMs);
    timer.unref?.();

    try {
      const response = await this.fetchFn(verifiedUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-TV-Ultra-Event': 'alert.email',
          'User-Agent': 'TV-Ultra-AlertWorker/1.0',
        },
        body: JSON.stringify({
          ...payload,
          channel: 'email',
          ...(recipient ? { to: recipient } : {}),
        }),
        signal: controller.signal,
        redirect: 'error',
      });

      if (response.ok) {
        return {
          channel: 'email',
          status: 'delivered',
          target: recipient ?? verifiedUrl,
          httpStatus: response.status,
        };
      }

      return {
        channel: 'email',
        status: 'failed',
        target: recipient ?? verifiedUrl,
        httpStatus: response.status,
        error: `Email relay returned HTTP ${response.status}`,
      };
    } catch (err) {
      return {
        channel: 'email',
        status: 'failed',
        target: recipient ?? verifiedUrl,
        error: err instanceof Error ? err.message : 'Email relay request failed.',
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
