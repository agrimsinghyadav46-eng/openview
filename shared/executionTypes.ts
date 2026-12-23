// ============================================================================
// Institutional OMS / Risk / Ledger / Broker Execution Contracts (Milestone 3)
// Shared between server (executionService, routes, workers) and frontend UI.
// ============================================================================

export type OrderType = 'market' | 'limit' | 'stop' | 'stop_limit';

export type OrderSide = 'buy' | 'sell';

export type OrderStatus =
  | 'pending'
  | 'open'
  | 'partially_filled'
  | 'filled'
  | 'cancelled'
  | 'rejected'
  | 'expired';

export type BrokerId = 'paper' | 'alpaca' | 'ibkr' | 'binance';

export type BrokerMode = 'paper' | 'live';

export type OrderActor = 'user' | 'agent' | 'worker' | 'broker' | 'risk_engine';

export type PositionSide = 'long' | 'short';

export type TradingBotStatus = 'running' | 'paused' | 'stopped' | 'killed' | 'error';

/** Role of an order within a bracket (OCO) group. */
export type BracketRole = 'entry' | 'stop_loss' | 'take_profit';

export const ORDER_TYPES: readonly OrderType[] = ['market', 'limit', 'stop', 'stop_limit'] as const;
export const ORDER_SIDES: readonly OrderSide[] = ['buy', 'sell'] as const;
export const ORDER_STATUSES: readonly OrderStatus[] = [
  'pending',
  'open',
  'partially_filled',
  'filled',
  'cancelled',
  'rejected',
  'expired',
] as const;
export const BROKER_IDS: readonly BrokerId[] = ['paper', 'alpaca', 'ibkr', 'binance'] as const;
export const ORDER_ACTORS: readonly OrderActor[] = [
  'user',
  'agent',
  'worker',
  'broker',
  'risk_engine',
] as const;
export const TRADING_BOT_STATUSES: readonly TradingBotStatus[] = [
  'running',
  'paused',
  'stopped',
  'killed',
  'error',
] as const;

/** Open (working) statuses that may still be triggered/filled or cancelled. */
export const WORKING_ORDER_STATUSES: readonly OrderStatus[] = [
  'pending',
  'open',
  'partially_filled',
] as const;

export interface OrderSubmitRequest {
  accountId?: string;
  idempotencyKey: string;
  symbol: string;
  side: OrderSide;
  orderType: OrderType;
  qty: number;
  limitPrice?: number;
  stopPrice?: number;
  stopLoss?: number;
  takeProfit?: number;
  /** Explicit reference/mark price (paper/test mode only, used when no live quote is available). */
  referencePrice?: number;
  /** Mandatory `true` for live broker orders and AI-agent originated orders (human-in-the-loop). */
  confirmedByUser?: boolean;
  actor?: OrderActor;
}

export interface TradingAccountDto {
  id: string;
  userId: string;
  name: string;
  mode: BrokerMode;
  brokerId: BrokerId;
  baseCurrency: string;
  initialBalance: number;
  cashBalance: number;
  equity: number;
  buyingPower: number;
  dailyStartEquity: number;
  /** Equity drawdown vs daily start, in percent (positive number = loss). */
  dailyDrawdownPct: number;
  realizedPnl: number;
  unrealizedPnl: number;
  grossExposure: number;
  maxPositionPct: number;
  maxDailyDrawdownPct: number;
  maxLeverage: number;
  killSwitchEngaged: boolean;
  killSwitchReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OrderDto {
  id: string;
  accountId: string;
  userId: string;
  idempotencyKey: string;
  brokerOrderId: string | null;
  symbol: string;
  side: OrderSide;
  orderType: OrderType;
  qty: number;
  filledQty: number;
  limitPrice: number | null;
  stopPrice: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  avgFillPrice: number | null;
  status: OrderStatus;
  parentOrderId: string | null;
  bracketRole: BracketRole | null;
  rejectReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface FillDto {
  id: string;
  orderId: string;
  accountId: string;
  userId: string;
  symbol: string;
  side: OrderSide;
  qty: number;
  price: number;
  spreadCost: number;
  slippageCost: number;
  commission: number;
  realizedPnl: number;
  executedAt: string;
}

export interface PositionDto {
  id: string;
  accountId: string;
  userId: string;
  symbol: string;
  side: PositionSide;
  qty: number;
  avgEntryPrice: number;
  /** Latest mark price (live quote when available, else avg entry). */
  markPrice: number;
  marketValue: number;
  unrealizedPnl: number;
  unrealizedPnlPct: number;
  stopLoss: number | null;
  takeProfit: number | null;
  realizedPnl: number;
  updatedAt: string;
}

export interface LedgerEntryDto {
  id: string;
  accountId: string;
  userId: string;
  txGroupId: string;
  orderId: string | null;
  fillId: string | null;
  entryType: string;
  accountCode: string;
  debit: number;
  credit: number;
  balanceAfter: number;
  memo: string | null;
  createdAt: string;
}

export interface OrderAuditLogDto {
  id: string;
  orderId: string;
  accountId: string;
  userId: string;
  fromStatus: string | null;
  toStatus: string;
  actor: OrderActor | string;
  reason: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface TradingBotDto {
  id: string;
  userId: string;
  accountId: string;
  strategyId: string | null;
  name: string;
  symbol: string;
  timeframe: string;
  status: TradingBotStatus | string;
  config: Record<string, unknown>;
  lastEvaluatedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ExecutionAccountSnapshot {
  account: TradingAccountDto;
  positions: PositionDto[];
  orders: OrderDto[];
  fills: FillDto[];
  ledger: LedgerEntryDto[];
  auditLogs: OrderAuditLogDto[];
  bots: TradingBotDto[];
}

export interface RiskLimitsUpdate {
  maxPositionPct?: number;
  maxDailyDrawdownPct?: number;
  maxLeverage?: number;
}

export interface BrokerModeUpdate {
  mode: BrokerMode;
  brokerId: BrokerId;
}

export interface KillSwitchRequest {
  accountId?: string;
  reason?: string;
  flattenPositions?: boolean;
  /** `true` engages (default), `false` resets the Kill Switch. */
  engage?: boolean;
}

export interface CreateTradingBotRequest {
  accountId?: string;
  strategyId?: string | null;
  name: string;
  symbol: string;
  timeframe?: string;
  status?: TradingBotStatus;
  config?: Record<string, unknown>;
}

export interface UpdateTradingBotRequest {
  status?: TradingBotStatus;
  name?: string;
  config?: Record<string, unknown>;
}

export interface SubmitOrderResult {
  order: OrderDto;
  fills: FillDto[];
  childOrders: OrderDto[];
  idempotentReplay: boolean;
}

export interface ExecutionPricing {
  midPrice: number;
  /** Final execution price including half-spread and slippage. */
  fillPrice: number;
  qty: number;
  notional: number;
  halfSpreadBps: number;
  slippageBps: number;
  spreadCost: number;
  slippageCost: number;
  commission: number;
}

export interface PreTradeRiskResult {
  allowed: boolean;
  code?: PreTradeRiskCode;
  reason?: string;
}

export type PreTradeRiskCode =
  | 'KILL_SWITCH_ENGAGED'
  | 'INVALID_QTY'
  | 'INVALID_PRICE'
  | 'INVALID_LOT_SIZE'
  | 'INVALID_TICK_SIZE'
  | 'MAX_POSITION_EXCEEDED'
  | 'MAX_DAILY_DRAWDOWN'
  | 'MAX_LEVERAGE_EXCEEDED'
  | 'INSUFFICIENT_BUYING_POWER';

export type ExecutionErrorCode =
  | 'VALIDATION_ERROR'
  | 'NOT_FOUND'
  | 'CONFIRMATION_REQUIRED'
  | 'BROKER_NOT_CONFIGURED'
  | 'BROKER_ERROR'
  | 'NO_MARKET_PRICE'
  | 'ORDER_NOT_CANCELLABLE'
  | 'KILL_SWITCH_ENGAGED'
  | 'CONFLICT';

/** Event published on CacheBus `user:notifications:<userId>`. */
export interface ExecutionNotificationEvent {
  type:
    | 'order_filled'
    | 'order_rejected'
    | 'order_cancelled'
    | 'order_open'
    | 'kill_switch_engaged'
    | 'kill_switch_reset'
    | 'risk_limits_updated'
    | 'broker_mode_changed';
  category: 'execution';
  userId: string;
  accountId: string;
  orderId?: string;
  symbol?: string;
  side?: OrderSide;
  qty?: number;
  price?: number;
  status?: OrderStatus;
  message: string;
  createdAt: string;
}

export const USER_NOTIFICATIONS_CHANNEL_PREFIX = 'user:notifications:';

export function userNotificationsChannel(userId: string): string {
  return `${USER_NOTIFICATIONS_CHANNEL_PREFIX}${userId}`;
}
