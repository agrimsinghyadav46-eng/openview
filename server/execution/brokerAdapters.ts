import crypto from 'node:crypto';
import type {
  BrokerId,
  BrokerMode,
  OrderSide,
  OrderType,
} from '../../shared/executionTypes.js';
import type { AppDb } from '../db/client.js';
import { getInstrumentSpec } from '../market/catalog.js';
import { assertPublicHttpsUrl, ssrfSafeFetch, type DnsLookupFn } from '../security/ssrf.js';
import { getDecryptedProviderConfig } from '../services/secretsStore.js';
import { calculateExecutionPricing, type ExecutionAssetClass } from './riskEngine.js';

// ============================================================================
// Errors
// ============================================================================

export class ExecutionError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(message: string, statusCode = 400, code = 'BAD_REQUEST', details?: Record<string, unknown>) {
    super(message);
    this.name = 'ExecutionError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

// ============================================================================
// Adapter contracts
// ============================================================================

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface BrokerQuote {
  price: number;
  bid?: number;
  ask?: number;
}

export interface BrokerOrderContext {
  userId: string;
  accountId: string;
  orderId: string;
  /** Client order id (derived from idempotency key) forwarded to the venue for dedup. */
  clientOrderId: string;
  symbol: string;
  side: OrderSide;
  orderType: OrderType;
  qty: number;
  limitPrice?: number | null;
  stopPrice?: number | null;
  /** Optional bracket legs (forwarded natively to venues that support bracket/OTO orders). */
  stopLoss?: number | null;
  takeProfit?: number | null;
  assetClass: ExecutionAssetClass;
  /** Live quote (already freshness-checked) if available. */
  quote?: BrokerQuote | null;
  /** Explicit paper/test reference price. */
  referencePrice?: number | null;
  volatilityRatio?: number;
}

export interface BrokerFillReport {
  qty: number;
  price: number;
  spreadCost: number;
  slippageCost: number;
  commission: number;
  midPrice?: number;
}

export interface BrokerSubmitResult {
  status: 'filled' | 'partially_filled' | 'open' | 'pending' | 'rejected';
  brokerOrderId: string | null;
  fill?: BrokerFillReport;
  rejectReason?: string;
  rejectCode?: string;
  raw?: unknown;
}

export interface BrokerCancelContext {
  userId: string;
  orderId: string;
  brokerOrderId: string | null;
  symbol: string;
}

export interface BrokerCancelResult {
  ok: boolean;
  message?: string;
}

export interface BrokerHealth {
  ok: boolean;
  brokerId: BrokerId;
  mode: BrokerMode;
  configured: boolean;
  latencyMs: number;
  message?: string;
}

export interface BrokerOrderStatusContext {
  userId: string;
  orderId: string;
  brokerOrderId: string;
  symbol: string;
}

/** Remote order state as reported by the venue (used by the reconciliation worker). */
export interface BrokerOrderStatusReport {
  state: 'open' | 'partially_filled' | 'filled' | 'cancelled' | 'rejected';
  /** Cumulative filled quantity reported by the venue. */
  filledQty: number;
  /** Venue volume-weighted average fill price (null when nothing is filled). */
  avgFillPrice: number | null;
  /** Cumulative commission in quote currency when the venue reports it on this endpoint (else 0). */
  commission: number;
  message?: string;
}

export interface BrokerAdapter {
  readonly brokerId: BrokerId;
  readonly mode: BrokerMode;
  /** Throws `BROKER_NOT_CONFIGURED` if credentials are missing. */
  assertConfigured(): Promise<void>;
  submitOrder(ctx: BrokerOrderContext): Promise<BrokerSubmitResult>;
  cancelOrder(ctx: BrokerCancelContext): Promise<BrokerCancelResult>;
  /** Reads the venue's current state of one order; null when the venue does not know it (HTTP 404). */
  getOrderStatus?(ctx: BrokerOrderStatusContext): Promise<BrokerOrderStatusReport | null>;
  healthCheck(): Promise<BrokerHealth>;
}

// ============================================================================
// Helpers
// ============================================================================

function round8(n: number): number {
  return Math.round(n * 1e8) / 1e8;
}

function toNum(value: unknown): number {
  const n = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : NaN;
  return Number.isFinite(n) ? n : 0;
}

function fmtQty(n: number): string {
  return String(round8(n));
}

/** Venue-safe client order id: `[A-Za-z0-9_-]{1,32}` deterministic hash of the idempotency key. */
export function toVenueClientOrderId(accountId: string, idempotencyKey: string): string {
  const digest = crypto
    .createHash('sha256')
    .update(`${accountId}:${idempotencyKey}`)
    .digest('base64url')
    .replace(/[^A-Za-z0-9_-]/g, '')
    .slice(0, 28);
  return `tvu_${digest}`;
}

async function readJsonSafe(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { message: text.slice(0, 500) };
  }
}

function extractErrorMessage(body: unknown, fallback: string): string {
  if (body && typeof body === 'object') {
    const rec = body as Record<string, unknown>;
    for (const key of ['message', 'msg', 'error', 'detail']) {
      if (typeof rec[key] === 'string' && rec[key]) return String(rec[key]).slice(0, 500);
    }
  }
  return fallback;
}

interface ResolvedBrokerCredentials {
  apiKey: string;
  apiSecret: string;
  baseUrl: string | null;
  config: Record<string, unknown>;
}

async function loadBrokerCredentials(
  userId: string,
  providerId: 'alpaca' | 'binance' | 'ibkr',
  db: AppDb | undefined,
  requireSecret: boolean,
): Promise<ResolvedBrokerCredentials> {
  const cfg = await getDecryptedProviderConfig(userId, providerId, { category: 'broker', db });
  const apiKey = cfg?.secrets.apiKey?.trim() ?? '';
  const apiSecret = cfg?.secrets.apiSecret?.trim() ?? '';
  if (!cfg || !cfg.enabled || !apiKey || (requireSecret && !apiSecret)) {
    throw new ExecutionError(
      `Broker "${providerId}" credentials are not configured. Add your ${providerId} API key${requireSecret ? ' and secret' : ''} under Connections (category: broker).`,
      422,
      'BROKER_NOT_CONFIGURED',
      { brokerId: providerId },
    );
  }
  return { apiKey, apiSecret, baseUrl: cfg.baseUrl, config: cfg.config ?? {} };
}

// ============================================================================
// Paper (internal simulator)
// ============================================================================

export interface PaperBrokerAdapterOptions {
  mode?: BrokerMode;
}

/**
 * Internal paper venue: market orders fill immediately at `calculateExecutionPricing`
 * against the live quote (or the explicit paper `referencePrice` when no live quote is
 * available); limit / stop / stop_limit orders are queued as `open` and later triggered
 * by `triggerPendingOrdersOnTick`.
 */
export class PaperBrokerAdapter implements BrokerAdapter {
  readonly brokerId: BrokerId = 'paper';
  readonly mode: BrokerMode;

  constructor(opts: PaperBrokerAdapterOptions = {}) {
    this.mode = opts.mode ?? 'paper';
  }

  async assertConfigured(): Promise<void> {
    // Internal simulator is always available.
  }

  async submitOrder(ctx: BrokerOrderContext): Promise<BrokerSubmitResult> {
    const brokerOrderId = `paper-${ctx.orderId}`;
    if (ctx.orderType !== 'market') {
      return { status: 'open', brokerOrderId };
    }

    const quoteMid = ctx.quote?.price && ctx.quote.price > 0 ? ctx.quote.price : null;
    const mid =
      quoteMid ??
      (ctx.referencePrice && Number.isFinite(ctx.referencePrice) && ctx.referencePrice > 0
        ? ctx.referencePrice
        : null);
    if (!mid) {
      return {
        status: 'rejected',
        brokerOrderId: null,
        rejectCode: 'NO_MARKET_PRICE',
        rejectReason: `No live quote available for ${ctx.symbol} and no paper reference price supplied.`,
      };
    }

    const pricing = calculateExecutionPricing(
      mid,
      ctx.side,
      ctx.qty,
      ctx.assetClass,
      ctx.volatilityRatio ?? 1,
    );
    return {
      status: 'filled',
      brokerOrderId,
      fill: {
        qty: pricing.qty,
        price: pricing.fillPrice,
        spreadCost: pricing.spreadCost,
        slippageCost: pricing.slippageCost,
        commission: pricing.commission,
        midPrice: pricing.midPrice,
      },
    };
  }

  async cancelOrder(): Promise<BrokerCancelResult> {
    return { ok: true };
  }

  async healthCheck(): Promise<BrokerHealth> {
    return { ok: true, brokerId: 'paper', mode: this.mode, configured: true, latencyMs: 0 };
  }
}

// ============================================================================
// Live adapter base
// ============================================================================

export interface LiveBrokerAdapterOptions {
  userId: string;
  mode: BrokerMode;
  db?: AppDb;
  fetchFn?: FetchLike;
  dnsLookup?: DnsLookupFn;
  timeoutMs?: number;
}

abstract class LiveBrokerAdapterBase implements BrokerAdapter {
  abstract readonly brokerId: BrokerId;
  readonly mode: BrokerMode;
  protected readonly userId: string;
  protected readonly db?: AppDb;
  protected readonly fetchFn: FetchLike;
  protected readonly dnsLookup?: DnsLookupFn;
  protected readonly timeoutMs: number;

  constructor(opts: LiveBrokerAdapterOptions) {
    this.userId = opts.userId;
    this.mode = opts.mode;
    this.db = opts.db;
    this.fetchFn = opts.fetchFn ?? ((input, init) => ssrfSafeFetch(input as string | URL, init));
    this.dnsLookup = opts.dnsLookup;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
  }

  abstract assertConfigured(): Promise<void>;
  abstract submitOrder(ctx: BrokerOrderContext): Promise<BrokerSubmitResult>;
  abstract cancelOrder(ctx: BrokerCancelContext): Promise<BrokerCancelResult>;
  abstract healthCheck(): Promise<BrokerHealth>;

  protected async request(
    url: string,
    init: RequestInit,
  ): Promise<{ status: number; ok: boolean; body: unknown }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchFn(url, { ...init, signal: controller.signal });
      const body = await readJsonSafe(res);
      return { status: res.status, ok: res.ok, body };
    } catch (err) {
      throw new ExecutionError(
        `${this.brokerId} request failed: ${err instanceof Error ? err.message : String(err)}`,
        502,
        'BROKER_ERROR',
      );
    } finally {
      clearTimeout(timer);
    }
  }

  protected async timedHealth(
    probe: () => Promise<{ ok: boolean; message?: string }>,
  ): Promise<BrokerHealth> {
    const started = performance.now();
    try {
      await this.assertConfigured();
    } catch (err) {
      return {
        ok: false,
        brokerId: this.brokerId,
        mode: this.mode,
        configured: false,
        latencyMs: 0,
        message: err instanceof Error ? err.message : String(err),
      };
    }
    try {
      const result = await probe();
      return {
        ok: result.ok,
        brokerId: this.brokerId,
        mode: this.mode,
        configured: true,
        latencyMs: Math.round((performance.now() - started) * 100) / 100,
        message: result.message,
      };
    } catch (err) {
      return {
        ok: false,
        brokerId: this.brokerId,
        mode: this.mode,
        configured: true,
        latencyMs: Math.round((performance.now() - started) * 100) / 100,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

// ============================================================================
// Alpaca Trading API (REST v2)
// ============================================================================

export const ALPACA_LIVE_BASE_URL = 'https://api.alpaca.markets';
export const ALPACA_PAPER_BASE_URL = 'https://paper-api.alpaca.markets';

function mapAlpacaStatus(status: string): BrokerSubmitResult['status'] {
  switch (status) {
    case 'filled':
      return 'filled';
    case 'partially_filled':
      return 'partially_filled';
    case 'rejected':
    case 'canceled':
    case 'expired':
    case 'suspended':
      return 'rejected';
    case 'pending_new':
    case 'accepted_for_bidding':
      return 'pending';
    default:
      return 'open';
  }
}

export class AlpacaBrokerAdapter extends LiveBrokerAdapterBase {
  readonly brokerId: BrokerId = 'alpaca';
  private creds: ResolvedBrokerCredentials | null = null;

  private async getCreds(): Promise<ResolvedBrokerCredentials> {
    if (!this.creds) {
      this.creds = await loadBrokerCredentials(this.userId, 'alpaca', this.db, true);
    }
    return this.creds;
  }

  async assertConfigured(): Promise<void> {
    await this.getCreds();
  }

  private async baseUrl(): Promise<string> {
    const creds = await this.getCreds();
    const paperFlag = creds.config.paper === true || this.mode === 'paper';
    return paperFlag ? ALPACA_PAPER_BASE_URL : ALPACA_LIVE_BASE_URL;
  }

  private async headers(): Promise<Record<string, string>> {
    const creds = await this.getCreds();
    return {
      'APCA-API-KEY-ID': creds.apiKey,
      'APCA-API-SECRET-KEY': creds.apiSecret,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
  }

  async submitOrder(ctx: BrokerOrderContext): Promise<BrokerSubmitResult> {
    const base = await this.baseUrl();
    const payload: Record<string, unknown> = {
      symbol: ctx.symbol,
      qty: fmtQty(ctx.qty),
      side: ctx.side,
      type: ctx.orderType,
      time_in_force: ctx.assetClass === 'crypto' ? 'gtc' : 'day',
      client_order_id: ctx.clientOrderId,
    };
    if (ctx.limitPrice != null) payload.limit_price = String(ctx.limitPrice);
    if (ctx.stopPrice != null) payload.stop_price = String(ctx.stopPrice);
    if (ctx.stopLoss != null || ctx.takeProfit != null) {
      payload.order_class = ctx.stopLoss != null && ctx.takeProfit != null ? 'bracket' : 'oto';
      if (ctx.takeProfit != null) payload.take_profit = { limit_price: String(ctx.takeProfit) };
      if (ctx.stopLoss != null) payload.stop_loss = { stop_price: String(ctx.stopLoss) };
    }

    const { ok, status, body } = await this.request(`${base}/v2/orders`, {
      method: 'POST',
      headers: await this.headers(),
      body: JSON.stringify(payload),
    });
    if (!ok) {
      return {
        status: 'rejected',
        brokerOrderId: null,
        rejectCode: 'BROKER_REJECTED',
        rejectReason: `Alpaca rejected order (HTTP ${status}): ${extractErrorMessage(body, 'unknown error')}`,
        raw: body,
      };
    }
    const rec = (body ?? {}) as Record<string, unknown>;
    const mapped = mapAlpacaStatus(String(rec.status ?? 'new'));
    const filledQty = toNum(rec.filled_qty);
    const avg = toNum(rec.filled_avg_price);
    return {
      status: mapped,
      brokerOrderId: typeof rec.id === 'string' ? rec.id : null,
      ...(filledQty > 0 && avg > 0
        ? { fill: { qty: filledQty, price: avg, spreadCost: 0, slippageCost: 0, commission: 0 } }
        : {}),
      ...(mapped === 'rejected' ? { rejectReason: `Alpaca order status: ${String(rec.status)}` } : {}),
      raw: body,
    };
  }

  async cancelOrder(ctx: BrokerCancelContext): Promise<BrokerCancelResult> {
    if (!ctx.brokerOrderId) return { ok: true, message: 'No venue order id; nothing to cancel.' };
    const base = await this.baseUrl();
    const { ok, status, body } = await this.request(
      `${base}/v2/orders/${encodeURIComponent(ctx.brokerOrderId)}`,
      { method: 'DELETE', headers: await this.headers() },
    );
    return ok || status === 404
      ? { ok: true }
      : { ok: false, message: extractErrorMessage(body, `Alpaca cancel failed (HTTP ${status})`) };
  }

  async getOrderStatus(ctx: BrokerOrderStatusContext): Promise<BrokerOrderStatusReport | null> {
    const base = await this.baseUrl();
    const { ok, status, body } = await this.request(
      `${base}/v2/orders/${encodeURIComponent(ctx.brokerOrderId)}`,
      { method: 'GET', headers: await this.headers() },
    );
    if (status === 404) return null;
    if (!ok) {
      throw new ExecutionError(extractErrorMessage(body, `Alpaca order lookup failed (HTTP ${status})`), 502, 'BROKER_ERROR');
    }
    const rec = (body ?? {}) as Record<string, unknown>;
    const raw = String(rec.status ?? '');
    const filledQty = toNum(rec.filled_qty);
    const avg = toNum(rec.filled_avg_price);
    const state: BrokerOrderStatusReport['state'] =
      raw === 'filled'
        ? 'filled'
        : raw === 'partially_filled'
          ? 'partially_filled'
          : raw === 'rejected' || raw === 'suspended'
            ? 'rejected'
            : raw === 'canceled' || raw === 'expired' || raw === 'done_for_day' || raw === 'replaced'
              ? 'cancelled'
              : 'open';
    return { state, filledQty, avgFillPrice: avg > 0 ? avg : null, commission: 0, message: `Alpaca status: ${raw}` };
  }

  async healthCheck(): Promise<BrokerHealth> {
    return this.timedHealth(async () => {
      const base = await this.baseUrl();
      const { ok, status, body } = await this.request(`${base}/v2/account`, {
        method: 'GET',
        headers: await this.headers(),
      });
      return { ok, message: ok ? 'Alpaca account reachable' : extractErrorMessage(body, `HTTP ${status}`) };
    });
  }
}

// ============================================================================
// Binance Spot REST (HMAC-SHA256 signed)
// ============================================================================

export const BINANCE_SPOT_BASE_URL = 'https://api.binance.com';
export const BINANCE_TESTNET_BASE_URL = 'https://testnet.binance.vision';

export function signBinanceQuery(query: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(query).digest('hex');
}

function mapBinanceStatus(status: string): BrokerSubmitResult['status'] {
  switch (status) {
    case 'FILLED':
      return 'filled';
    case 'PARTIALLY_FILLED':
      return 'partially_filled';
    case 'REJECTED':
    case 'EXPIRED':
    case 'CANCELED':
    case 'EXPIRED_IN_MATCH':
      return 'rejected';
    case 'PENDING_NEW':
      return 'pending';
    default:
      return 'open';
  }
}

export class BinanceBrokerAdapter extends LiveBrokerAdapterBase {
  readonly brokerId: BrokerId = 'binance';
  private creds: ResolvedBrokerCredentials | null = null;
  private readonly now: () => number;

  constructor(opts: LiveBrokerAdapterOptions & { now?: () => number }) {
    super(opts);
    this.now = opts.now ?? (() => Date.now());
  }

  private async getCreds(): Promise<ResolvedBrokerCredentials> {
    if (!this.creds) {
      this.creds = await loadBrokerCredentials(this.userId, 'binance', this.db, true);
    }
    return this.creds;
  }

  async assertConfigured(): Promise<void> {
    await this.getCreds();
  }

  private async baseUrl(): Promise<string> {
    const creds = await this.getCreds();
    return creds.config.testnet === true || this.mode === 'paper'
      ? BINANCE_TESTNET_BASE_URL
      : BINANCE_SPOT_BASE_URL;
  }

  private venueSymbol(symbol: string): string {
    const spec = getInstrumentSpec(symbol);
    return (spec?.providerSymbols.binance ?? symbol).replace(/[^A-Z0-9]/gi, '').toUpperCase();
  }

  private async signedRequest(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    params: Record<string, string>,
  ): Promise<{ status: number; ok: boolean; body: unknown }> {
    const creds = await this.getCreds();
    const base = await this.baseUrl();
    const qs = new URLSearchParams({
      ...params,
      recvWindow: '5000',
      timestamp: String(this.now()),
    }).toString();
    const signature = signBinanceQuery(qs, creds.apiSecret);
    return this.request(`${base}${path}?${qs}&signature=${signature}`, {
      method,
      headers: { 'X-MBX-APIKEY': creds.apiKey, Accept: 'application/json' },
    });
  }

  async submitOrder(ctx: BrokerOrderContext): Promise<BrokerSubmitResult> {
    const params: Record<string, string> = {
      symbol: this.venueSymbol(ctx.symbol),
      side: ctx.side === 'buy' ? 'BUY' : 'SELL',
      quantity: fmtQty(ctx.qty),
      newClientOrderId: ctx.clientOrderId,
      newOrderRespType: 'FULL',
    };
    switch (ctx.orderType) {
      case 'market':
        params.type = 'MARKET';
        break;
      case 'limit':
        params.type = 'LIMIT';
        params.timeInForce = 'GTC';
        params.price = String(ctx.limitPrice);
        break;
      case 'stop':
        params.type = 'STOP_LOSS';
        params.stopPrice = String(ctx.stopPrice);
        break;
      case 'stop_limit':
        params.type = 'STOP_LOSS_LIMIT';
        params.timeInForce = 'GTC';
        params.price = String(ctx.limitPrice);
        params.stopPrice = String(ctx.stopPrice);
        break;
    }

    const { ok, status, body } = await this.signedRequest('POST', '/api/v3/order', params);
    if (!ok) {
      return {
        status: 'rejected',
        brokerOrderId: null,
        rejectCode: 'BROKER_REJECTED',
        rejectReason: `Binance rejected order (HTTP ${status}): ${extractErrorMessage(body, 'unknown error')}`,
        raw: body,
      };
    }
    const rec = (body ?? {}) as Record<string, unknown>;
    const executedQty = toNum(rec.executedQty);
    const quoteQty = toNum(rec.cummulativeQuoteQty);
    const fillsArr = Array.isArray(rec.fills) ? (rec.fills as Array<Record<string, unknown>>) : [];
    const commission = fillsArr.reduce((sum, f) => {
      const asset = String(f.commissionAsset ?? '');
      const c = toNum(f.commission);
      // Quote-asset commissions are expressed in USD(T); base-asset commissions converted at fill price
      return sum + (asset.startsWith('USD') ? c : c * toNum(f.price));
    }, 0);
    const mapped = mapBinanceStatus(String(rec.status ?? 'NEW'));
    return {
      status: mapped,
      brokerOrderId: rec.orderId != null ? String(rec.orderId) : null,
      ...(executedQty > 0 && quoteQty > 0
        ? {
            fill: {
              qty: executedQty,
              price: round8(quoteQty / executedQty),
              spreadCost: 0,
              slippageCost: 0,
              commission: round8(commission),
            },
          }
        : {}),
      ...(mapped === 'rejected' ? { rejectReason: `Binance order status: ${String(rec.status)}` } : {}),
      raw: body,
    };
  }

  async cancelOrder(ctx: BrokerCancelContext): Promise<BrokerCancelResult> {
    if (!ctx.brokerOrderId) return { ok: true, message: 'No venue order id; nothing to cancel.' };
    const { ok, status, body } = await this.signedRequest('DELETE', '/api/v3/order', {
      symbol: this.venueSymbol(ctx.symbol),
      orderId: ctx.brokerOrderId,
    });
    return ok
      ? { ok: true }
      : { ok: false, message: extractErrorMessage(body, `Binance cancel failed (HTTP ${status})`) };
  }

  // shortcut: /api/v3/order does not return commissions, so reconciled Binance fills carry commission 0.
  // Upgrade by summing /api/v3/myTrades?orderId when exact fee accounting is required.
  async getOrderStatus(ctx: BrokerOrderStatusContext): Promise<BrokerOrderStatusReport | null> {
    const { ok, status, body } = await this.signedRequest('GET', '/api/v3/order', {
      symbol: this.venueSymbol(ctx.symbol),
      orderId: ctx.brokerOrderId,
    });
    const rec = (body ?? {}) as Record<string, unknown>;
    if (status === 404 || (!ok && toNum(rec.code) === -2013)) return null; // -2013: Order does not exist
    if (!ok) {
      throw new ExecutionError(extractErrorMessage(body, `Binance order lookup failed (HTTP ${status})`), 502, 'BROKER_ERROR');
    }
    const raw = String(rec.status ?? '');
    const executed = toNum(rec.executedQty);
    const quote = toNum(rec.cummulativeQuoteQty);
    const state: BrokerOrderStatusReport['state'] =
      raw === 'FILLED'
        ? 'filled'
        : raw === 'PARTIALLY_FILLED'
          ? 'partially_filled'
          : raw === 'REJECTED'
            ? 'rejected'
            : raw === 'CANCELED' || raw === 'EXPIRED' || raw === 'EXPIRED_IN_MATCH'
              ? 'cancelled'
              : 'open';
    return {
      state,
      filledQty: executed,
      avgFillPrice: executed > 0 && quote > 0 ? round8(quote / executed) : null,
      commission: 0,
      message: `Binance status: ${raw}`,
    };
  }

  async healthCheck(): Promise<BrokerHealth> {
    return this.timedHealth(async () => {
      const { ok, status, body } = await this.signedRequest('GET', '/api/v3/account', {});
      return { ok, message: ok ? 'Binance account reachable' : extractErrorMessage(body, `HTTP ${status}`) };
    });
  }
}

// ============================================================================
// Interactive Brokers Client Portal Gateway REST
// ============================================================================

export class IbkrBrokerAdapter extends LiveBrokerAdapterBase {
  readonly brokerId: BrokerId = 'ibkr';
  private creds: ResolvedBrokerCredentials | null = null;
  private verifiedBase: string | null = null;

  private async getCreds(): Promise<ResolvedBrokerCredentials> {
    if (!this.creds) {
      this.creds = await loadBrokerCredentials(this.userId, 'ibkr', this.db, false);
    }
    return this.creds;
  }

  async assertConfigured(): Promise<void> {
    const creds = await this.getCreds();
    const rawBase =
      creds.baseUrl ??
      (typeof creds.config.gatewayUrl === 'string' ? creds.config.gatewayUrl : null);
    const accountId = typeof creds.config.accountId === 'string' ? creds.config.accountId.trim() : '';
    if (!rawBase || !accountId) {
      throw new ExecutionError(
        'IBKR Client Portal Gateway base URL and accountId must be configured under Connections (category: broker).',
        422,
        'BROKER_NOT_CONFIGURED',
        { brokerId: 'ibkr' },
      );
    }
    if (!this.verifiedBase) {
      const verified = await assertPublicHttpsUrl(
        rawBase,
        this.dnsLookup ? { lookup: this.dnsLookup } : undefined,
      );
      this.verifiedBase = verified.normalized.replace(/\/+$/, '');
    }
  }

  private async ctx(): Promise<{ base: string; accountId: string; headers: Record<string, string> }> {
    await this.assertConfigured();
    const creds = await this.getCreds();
    return {
      base: this.verifiedBase!,
      accountId: String(creds.config.accountId).trim(),
      headers: {
        Authorization: `Bearer ${creds.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
    };
  }

  private async resolveConid(symbol: string): Promise<number> {
    const creds = await this.getCreds();
    const map = creds.config.conids;
    if (map && typeof map === 'object' && !Array.isArray(map)) {
      const mapped = (map as Record<string, unknown>)[symbol];
      if (typeof mapped === 'number' || typeof mapped === 'string') return Number(mapped);
    }
    const { base, headers } = await this.ctx();
    const { ok, body } = await this.request(
      `${base}/v1/api/iserver/secdef/search?symbol=${encodeURIComponent(symbol)}`,
      { method: 'GET', headers },
    );
    const first = ok && Array.isArray(body) ? (body[0] as Record<string, unknown> | undefined) : undefined;
    const conid = first ? Number(first.conid) : NaN;
    if (!Number.isFinite(conid) || conid <= 0) {
      throw new ExecutionError(`IBKR contract id not found for ${symbol}.`, 422, 'BROKER_ERROR');
    }
    return conid;
  }

  async submitOrder(ctx: BrokerOrderContext): Promise<BrokerSubmitResult> {
    const { base, accountId, headers } = await this.ctx();
    const conid = await this.resolveConid(ctx.symbol);
    const typeMap: Record<OrderType, string> = {
      market: 'MKT',
      limit: 'LMT',
      stop: 'STP',
      stop_limit: 'STOP_LIMIT',
    };
    const order: Record<string, unknown> = {
      acctId: accountId,
      conid,
      cOID: ctx.clientOrderId,
      orderType: typeMap[ctx.orderType],
      side: ctx.side === 'buy' ? 'BUY' : 'SELL',
      quantity: round8(ctx.qty),
      tif: 'DAY',
    };
    if (ctx.orderType === 'limit') order.price = ctx.limitPrice;
    if (ctx.orderType === 'stop') order.price = ctx.stopPrice;
    if (ctx.orderType === 'stop_limit') {
      order.price = ctx.limitPrice;
      order.auxPrice = ctx.stopPrice;
    }

    let resp = await this.request(
      `${base}/v1/api/iserver/account/${encodeURIComponent(accountId)}/orders`,
      { method: 'POST', headers, body: JSON.stringify({ orders: [order] }) },
    );

    // Client Portal may require precautionary-message confirmation; the human already
    // confirmed via `confirmedByUser`, so acknowledge up to 3 reply prompts.
    for (let i = 0; i < 3 && resp.ok && Array.isArray(resp.body); i += 1) {
      const first = resp.body[0] as Record<string, unknown> | undefined;
      if (!first || typeof first.id !== 'string' || first.order_id !== undefined) break;
      resp = await this.request(`${base}/v1/api/iserver/reply/${encodeURIComponent(first.id)}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ confirmed: true }),
      });
    }

    if (!resp.ok) {
      return {
        status: 'rejected',
        brokerOrderId: null,
        rejectCode: 'BROKER_REJECTED',
        rejectReason: `IBKR rejected order (HTTP ${resp.status}): ${extractErrorMessage(resp.body, 'unknown error')}`,
        raw: resp.body,
      };
    }
    const first = (Array.isArray(resp.body) ? resp.body[0] : resp.body) as
      | Record<string, unknown>
      | undefined;
    const orderStatus = String(first?.order_status ?? 'Submitted');
    const status: BrokerSubmitResult['status'] =
      orderStatus === 'Filled'
        ? 'filled'
        : orderStatus === 'Cancelled' || orderStatus === 'Inactive'
          ? 'rejected'
          : 'open';
    return {
      status,
      brokerOrderId: first?.order_id != null ? String(first.order_id) : null,
      ...(status === 'rejected' ? { rejectReason: `IBKR order status: ${orderStatus}` } : {}),
      raw: resp.body,
    };
  }

  async cancelOrder(ctx: BrokerCancelContext): Promise<BrokerCancelResult> {
    if (!ctx.brokerOrderId) return { ok: true, message: 'No venue order id; nothing to cancel.' };
    const { base, accountId, headers } = await this.ctx();
    const { ok, status, body } = await this.request(
      `${base}/v1/api/iserver/account/${encodeURIComponent(accountId)}/order/${encodeURIComponent(ctx.brokerOrderId)}`,
      { method: 'DELETE', headers },
    );
    return ok
      ? { ok: true }
      : { ok: false, message: extractErrorMessage(body, `IBKR cancel failed (HTTP ${status})`) };
  }

  async getOrderStatus(ctx: BrokerOrderStatusContext): Promise<BrokerOrderStatusReport | null> {
    const { base, headers } = await this.ctx();
    const { ok, status, body } = await this.request(
      `${base}/v1/api/iserver/account/order/status/${encodeURIComponent(ctx.brokerOrderId)}`,
      { method: 'GET', headers },
    );
    if (status === 404) return null;
    if (!ok) {
      throw new ExecutionError(extractErrorMessage(body, `IBKR order lookup failed (HTTP ${status})`), 502, 'BROKER_ERROR');
    }
    const rec = (body ?? {}) as Record<string, unknown>;
    const raw = String(rec.order_status ?? '');
    const filledQty = toNum(rec.cum_fill);
    const avg = toNum(rec.average_price);
    const state: BrokerOrderStatusReport['state'] =
      raw === 'Filled'
        ? 'filled'
        : raw === 'Cancelled' || raw === 'Inactive'
          ? 'cancelled'
          : filledQty > 0
            ? 'partially_filled'
            : 'open';
    return { state, filledQty, avgFillPrice: avg > 0 ? avg : null, commission: 0, message: `IBKR status: ${raw}` };
  }

  async healthCheck(): Promise<BrokerHealth> {
    return this.timedHealth(async () => {
      const { base, headers } = await this.ctx();
      const { ok, status, body } = await this.request(`${base}/v1/api/iserver/auth/status`, {
        method: 'POST',
        headers,
      });
      const authed = ok && Boolean((body as Record<string, unknown> | null)?.authenticated);
      return {
        ok: authed,
        message: authed ? 'IBKR gateway authenticated' : extractErrorMessage(body, `HTTP ${status}`),
      };
    });
  }
}

// ============================================================================
// Factory
// ============================================================================

export interface BrokerAdapterFactoryInput {
  userId: string;
  brokerId: BrokerId;
  mode: BrokerMode;
  db?: AppDb;
  fetchFn?: FetchLike;
  dnsLookup?: DnsLookupFn;
}

export type BrokerAdapterFactory = (input: BrokerAdapterFactoryInput) => BrokerAdapter;

export const createBrokerAdapter: BrokerAdapterFactory = (input) => {
  const base: LiveBrokerAdapterOptions = {
    userId: input.userId,
    mode: input.mode,
    db: input.db,
    fetchFn: input.fetchFn,
    dnsLookup: input.dnsLookup,
  };
  switch (input.brokerId) {
    case 'alpaca':
      return new AlpacaBrokerAdapter(base);
    case 'binance':
      return new BinanceBrokerAdapter(base);
    case 'ibkr':
      return new IbkrBrokerAdapter(base);
    case 'paper':
    default:
      return new PaperBrokerAdapter({ mode: input.mode });
  }
};

/** True when the venue is the internal paper simulator (orders matched in-process). */
export function isInternalPaperVenue(brokerId: BrokerId): boolean {
  return brokerId === 'paper';
}
