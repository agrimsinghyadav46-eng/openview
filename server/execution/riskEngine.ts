import type {
  ExecutionPricing,
  OrderSide,
  PositionSide,
  PreTradeRiskResult,
} from '../../shared/executionTypes.js';
import type { CanonicalInstrumentSpec, MarketAssetClass } from '../../shared/marketDataTypes.js';

// ============================================================================
// Pure, deterministic execution math & pre-trade risk controls.
// No I/O, no clocks, no randomness: identical inputs => identical outputs.
// ============================================================================

export type ExecutionAssetClass = MarketAssetClass;

interface AssetCostModel {
  /** Quoted half-spread in basis points (mid -> touch). */
  halfSpreadBps: number;
  /** Baseline slippage in bps for a "normal" order in normal volatility. */
  baseSlippageBps: number;
  /** Square-root market impact coefficient (bps per sqrt(notional / impactRefNotional)). */
  impactCoefBps: number;
  /** Reference notional for the impact model. */
  impactRefNotional: number;
  /** Commission model. */
  commission: (qty: number, notional: number) => number;
}

const MAX_SLIPPAGE_BPS = 75;
const MAX_VOL_MULTIPLIER = 4;

function round8(n: number): number {
  return Math.round(n * 1e8) / 1e8;
}

/**
 * Institutional cost models per asset class.
 * - US equities / ETFs: IBKR Pro tiered-like $0.005/share, $1.00 min, capped at 1% of notional.
 * - Crypto spot: Binance taker 10 bps of notional.
 * - FX: 0.2 bps of notional, $2.00 minimum.
 * - Metals: 1 bp of notional, $1.00 minimum.
 */
export const ASSET_COST_MODELS: Record<ExecutionAssetClass, AssetCostModel> = {
  stocks: {
    halfSpreadBps: 1.0,
    baseSlippageBps: 0.5,
    impactCoefBps: 2.0,
    impactRefNotional: 1_000_000,
    commission: (qty, notional) => Math.min(Math.max(1.0, qty * 0.005), notional * 0.01),
  },
  indices: {
    halfSpreadBps: 0.5,
    baseSlippageBps: 0.25,
    impactCoefBps: 1.0,
    impactRefNotional: 5_000_000,
    commission: (qty, notional) => Math.min(Math.max(1.0, qty * 0.005), notional * 0.01),
  },
  crypto: {
    halfSpreadBps: 2.5,
    baseSlippageBps: 1.5,
    impactCoefBps: 6.0,
    impactRefNotional: 500_000,
    commission: (_qty, notional) => notional * 0.001,
  },
  forex: {
    halfSpreadBps: 0.4,
    baseSlippageBps: 0.2,
    impactCoefBps: 0.5,
    impactRefNotional: 10_000_000,
    commission: (_qty, notional) => Math.max(2.0, notional * 0.00002),
  },
  metals: {
    halfSpreadBps: 1.5,
    baseSlippageBps: 1.0,
    impactCoefBps: 3.0,
    impactRefNotional: 1_000_000,
    commission: (_qty, notional) => Math.max(1.0, notional * 0.0001),
  },
};

export function sideSign(side: OrderSide): 1 | -1 {
  return side === 'buy' ? 1 : -1;
}

/**
 * Computes a realistic execution price for an aggressive (taking) order:
 *   fill = mid * (1 + sign * (halfSpreadBps + slippageBps) / 10_000)
 * where slippage = baseSlippage * clamp(volatilityRatio, 1, 4) + impactCoef * sqrt(notional / ref).
 * Commission follows the per-asset-class institutional schedule.
 */
export function calculateExecutionPricing(
  midPrice: number,
  side: OrderSide,
  qty: number,
  assetClass: ExecutionAssetClass = 'stocks',
  volatilityRatio = 1,
): ExecutionPricing {
  if (!Number.isFinite(midPrice) || midPrice <= 0) {
    throw new RangeError('midPrice must be a finite positive number.');
  }
  if (!Number.isFinite(qty) || qty <= 0) {
    throw new RangeError('qty must be a finite positive number.');
  }
  const model = ASSET_COST_MODELS[assetClass] ?? ASSET_COST_MODELS.stocks;
  const volRatio = Number.isFinite(volatilityRatio) && volatilityRatio > 0 ? volatilityRatio : 1;
  const volMultiplier = Math.min(MAX_VOL_MULTIPLIER, Math.max(1, volRatio));

  const notional = midPrice * qty;
  const impactBps = model.impactCoefBps * Math.sqrt(notional / model.impactRefNotional);
  const slippageBps = Math.min(
    MAX_SLIPPAGE_BPS,
    model.baseSlippageBps * volMultiplier + impactBps,
  );
  const halfSpreadBps = model.halfSpreadBps;
  const sign = sideSign(side);

  const fillPrice = midPrice * (1 + (sign * (halfSpreadBps + slippageBps)) / 10_000);
  const spreadCost = midPrice * (halfSpreadBps / 10_000) * qty;
  const slippageCost = midPrice * (slippageBps / 10_000) * qty;
  const commission = model.commission(qty, fillPrice * qty);

  return {
    midPrice: round8(midPrice),
    fillPrice: round8(fillPrice),
    qty: round8(qty),
    notional: round8(fillPrice * qty),
    halfSpreadBps: round8(halfSpreadBps),
    slippageBps: round8(slippageBps),
    spreadCost: round8(spreadCost),
    slippageCost: round8(slippageCost),
    commission: round8(commission),
  };
}


// ============================================================================
// Tick size / lot size / precision enforcement (from market/catalog.ts specs)
// ============================================================================

export type InstrumentRules = Pick<CanonicalInstrumentSpec, 'symbol' | 'tickSize' | 'lotSize' | 'precision'>;

export interface TickLotInput {
  qty: number;
  limitPrice?: number | null;
  stopPrice?: number | null;
  stopLoss?: number | null;
  takeProfit?: number | null;
}

export type TickLotResult =
  | {
      ok: true;
      qty: number;
      limitPrice: number | null;
      stopPrice: number | null;
      stopLoss: number | null;
      takeProfit: number | null;
      /** Human-readable notes for every price that was rounded to the tick grid. */
      notes: string[];
    }
  | { ok: false; code: 'INVALID_LOT_SIZE' | 'INVALID_TICK_SIZE'; reason: string };

const GRID_EPS = 1e-9;

function onGrid(value: number, step: number): boolean {
  const ratio = value / step;
  return Math.abs(ratio - Math.round(ratio)) <= GRID_EPS * Math.max(1, Math.abs(ratio));
}

function decimalsOf(step: number): number {
  return Math.min(12, Math.max(0, Math.ceil(-Math.log10(step) - 1e-9)));
}

/**
 * Enforces instrument rules before an order is submitted:
 *  - qty must be at least one lot and an exact multiple of lotSize (rejected, never silently resized).
 *  - limit/stop/stopLoss/takeProfit prices are rounded to the nearest tickSize (with a note);
 *    a price that would round to <= 0 is rejected.
 * Unknown instruments (rules undefined) pass through unchanged.
 */
export function normalizeOrderToInstrument(
  rules: InstrumentRules | undefined,
  order: TickLotInput,
): TickLotResult {
  const prices = {
    limitPrice: order.limitPrice ?? null,
    stopPrice: order.stopPrice ?? null,
    stopLoss: order.stopLoss ?? null,
    takeProfit: order.takeProfit ?? null,
  };
  if (!rules) return { ok: true, qty: order.qty, ...prices, notes: [] };

  const { lotSize, tickSize, symbol } = rules;
  if (lotSize > 0) {
    if (order.qty < lotSize * (1 - GRID_EPS)) {
      return {
        ok: false,
        code: 'INVALID_LOT_SIZE',
        reason: `Quantity ${order.qty} is below the minimum lot size ${lotSize} for ${symbol}.`,
      };
    }
    if (!onGrid(order.qty, lotSize)) {
      const lots = Math.floor(order.qty / lotSize + GRID_EPS);
      const nearest = round8(lots * lotSize);
      return {
        ok: false,
        code: 'INVALID_LOT_SIZE',
        reason: `Quantity ${order.qty} is not a multiple of lot size ${lotSize} for ${symbol}. Nearest valid quantity: ${nearest}.`,
      };
    }
  }

  const notes: string[] = [];
  if (tickSize > 0) {
    const digits = decimalsOf(tickSize);
    for (const key of ['limitPrice', 'stopPrice', 'stopLoss', 'takeProfit'] as const) {
      const v = prices[key];
      if (v === null || onGrid(v, tickSize)) continue;
      const rounded = Number((Math.round(v / tickSize) * tickSize).toFixed(digits));
      if (!(rounded > 0)) {
        return {
          ok: false,
          code: 'INVALID_TICK_SIZE',
          reason: `${key} ${v} is below the minimum price increment ${tickSize} for ${symbol}.`,
        };
      }
      notes.push(`${key} ${v} rounded to ${rounded} (tick size ${tickSize})`);
      prices[key] = rounded;
    }
  }
  return { ok: true, qty: order.qty, ...prices, notes };
}
// ============================================================================
// Pre-trade risk
// ============================================================================

export interface RiskAccountState {
  killSwitchEngaged: boolean;
  equity: number;
  dailyStartEquity: number;
  maxPositionPct: number;
  maxDailyDrawdownPct: number;
  maxLeverage: number;
  killSwitchReason?: string | null;
}

export interface RiskPositionState {
  symbol: string;
  side: PositionSide | string;
  qty: number;
  avgEntryPrice: number;
  /** Optional current mark; defaults to avgEntryPrice. */
  markPrice?: number;
}

export interface RiskOrderInput {
  symbol: string;
  side: OrderSide;
  qty: number;
  limitPrice?: number | null;
  stopPrice?: number | null;
  stopLoss?: number | null;
  takeProfit?: number | null;
}

function signedQty(pos: RiskPositionState): number {
  return pos.side === 'short' ? -Math.abs(pos.qty) : Math.abs(pos.qty);
}

function isFinitePositiveOrUndefined(n: unknown): boolean {
  return n === undefined || n === null || (typeof n === 'number' && Number.isFinite(n) && n > 0);
}

export function computeDailyDrawdownPct(equity: number, dailyStartEquity: number): number {
  if (!Number.isFinite(dailyStartEquity) || dailyStartEquity <= 0) return 0;
  return ((dailyStartEquity - equity) / dailyStartEquity) * 100;
}

export function computeGrossExposure(
  positions: readonly RiskPositionState[],
  excludeSymbol?: string,
): number {
  let gross = 0;
  for (const p of positions) {
    if (excludeSymbol && p.symbol === excludeSymbol) continue;
    const mark = p.markPrice && p.markPrice > 0 ? p.markPrice : p.avgEntryPrice;
    gross += Math.abs(p.qty) * mark;
  }
  return gross;
}

/**
 * Deterministic pre-trade risk gate. Checks, in order:
 *  (a) Kill Switch engaged -> reject
 *  (b) qty > 0 and all supplied prices finite & positive
 *  (c) projected position notional <= maxPositionPct% of equity
 *  (d) daily drawdown (dailyStartEquity - equity) / dailyStartEquity * 100 >= maxDailyDrawdownPct -> reject
 *  (e) projected gross exposure <= maxLeverage * equity (buying power)
 * Pure risk-reducing orders (that shrink |position| without flipping) skip (c)-(e).
 */
export function evaluatePreTradeRisk(
  account: RiskAccountState,
  existingPositions: readonly RiskPositionState[],
  req: RiskOrderInput,
  estPrice: number,
  instrument?: InstrumentRules,
): PreTradeRiskResult {
  if (account.killSwitchEngaged) {
    return {
      allowed: false,
      code: 'KILL_SWITCH_ENGAGED',
      reason: `Kill Switch is engaged${account.killSwitchReason ? `: ${account.killSwitchReason}` : ''}. All new orders are blocked.`,
    };
  }

  // Tick/lot gate (only when the caller supplies instrument rules): off-grid orders are rejected here
  // even if a caller skipped normalizeOrderToInstrument().
  if (instrument && typeof req.qty === 'number' && Number.isFinite(req.qty) && req.qty > 0) {
    const tl = normalizeOrderToInstrument(instrument, req);
    if (!tl.ok) return { allowed: false, code: tl.code, reason: tl.reason };
    if (tl.notes.length > 0) {
      return {
        allowed: false,
        code: 'INVALID_TICK_SIZE',
        reason: `Prices must be on the ${instrument.tickSize} tick grid: ${tl.notes.join('; ')}.`,
      };
    }
  }

  if (typeof req.qty !== 'number' || !Number.isFinite(req.qty) || req.qty <= 0) {
    return { allowed: false, code: 'INVALID_QTY', reason: 'Order quantity must be a finite number > 0.' };
  }

  if (!Number.isFinite(estPrice) || estPrice <= 0) {
    return {
      allowed: false,
      code: 'INVALID_PRICE',
      reason: 'A finite positive reference price is required for pre-trade risk evaluation.',
    };
  }
  for (const [label, value] of [
    ['limitPrice', req.limitPrice],
    ['stopPrice', req.stopPrice],
    ['stopLoss', req.stopLoss],
    ['takeProfit', req.takeProfit],
  ] as const) {
    if (!isFinitePositiveOrUndefined(value)) {
      return { allowed: false, code: 'INVALID_PRICE', reason: `${label} must be a finite positive number.` };
    }
  }

  const equity = account.equity;
  if (!Number.isFinite(equity) || equity <= 0) {
    return {
      allowed: false,
      code: 'INSUFFICIENT_BUYING_POWER',
      reason: 'Account equity is depleted; new risk cannot be added.',
    };
  }

  const symbol = req.symbol;
  const existing = existingPositions.find((p) => p.symbol === symbol);
  const currentSigned = existing ? signedQty(existing) : 0;
  const delta = sideSign(req.side) * req.qty;
  const projectedSigned = currentSigned + delta;

  const reducesOnly =
    currentSigned !== 0 &&
    Math.sign(projectedSigned) !== -Math.sign(currentSigned) &&
    Math.abs(projectedSigned) < Math.abs(currentSigned) + 1e-12;
  if (reducesOnly) {
    return { allowed: true };
  }

  // (c) Max position notional as % of equity
  const projectedNotional = Math.abs(projectedSigned) * estPrice;
  const maxPositionNotional = (account.maxPositionPct / 100) * equity;
  if (projectedNotional > maxPositionNotional * (1 + 1e-9)) {
    return {
      allowed: false,
      code: 'MAX_POSITION_EXCEEDED',
      reason: `Projected ${symbol} position notional $${projectedNotional.toFixed(2)} exceeds max position limit ${account.maxPositionPct}% of equity ($${maxPositionNotional.toFixed(2)}).`,
    };
  }

  // (d) Daily drawdown circuit breaker
  const ddPct = computeDailyDrawdownPct(equity, account.dailyStartEquity);
  if (ddPct >= account.maxDailyDrawdownPct) {
    return {
      allowed: false,
      code: 'MAX_DAILY_DRAWDOWN',
      reason: `Daily drawdown ${ddPct.toFixed(2)}% has reached the ${account.maxDailyDrawdownPct}% limit. Only risk-reducing orders are permitted today.`,
    };
  }

  // (e) Gross exposure / leverage
  const otherGross = computeGrossExposure(existingPositions, symbol);
  const projectedGross = otherGross + projectedNotional;
  const maxGross = account.maxLeverage * equity;
  if (projectedGross > maxGross * (1 + 1e-9)) {
    return {
      allowed: false,
      code: 'MAX_LEVERAGE_EXCEEDED',
      reason: `Projected gross exposure $${projectedGross.toFixed(2)} exceeds ${account.maxLeverage}x leverage buying power ($${maxGross.toFixed(2)}).`,
    };
  }

  return { allowed: true };
}

/** True if an open order should trigger at the given market price. */
export function isOrderTriggered(
  order: {
    side: OrderSide | string;
    orderType: string;
    limitPrice?: number | null;
    stopPrice?: number | null;
  },
  price: number,
  quote?: { bid?: number; ask?: number },
): boolean {
  if (!Number.isFinite(price) || price <= 0) return false;
  const buyRef = quote?.ask && quote.ask > 0 ? quote.ask : price;
  const sellRef = quote?.bid && quote.bid > 0 ? quote.bid : price;
  const limitOk = (lp: number) => (order.side === 'buy' ? buyRef <= lp : sellRef >= lp);
  const stopHit = (sp: number) => (order.side === 'buy' ? price >= sp : price <= sp);

  switch (order.orderType) {
    case 'limit':
      return order.limitPrice != null && limitOk(order.limitPrice);
    case 'stop':
      return order.stopPrice != null && stopHit(order.stopPrice);
    case 'stop_limit':
      return (
        order.stopPrice != null &&
        order.limitPrice != null &&
        stopHit(order.stopPrice) &&
        limitOk(order.limitPrice)
      );
    default:
      return false;
  }
}
