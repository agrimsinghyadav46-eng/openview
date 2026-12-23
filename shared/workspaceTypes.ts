// ============================================================================
// Multi-Tenant Workspace, Chart Layouts, Alerts, Strategies & Backtests Types
// ============================================================================

export type WorkspaceAlertKind =
  | 'price_above'
  | 'price_below'
  | 'volatility_cluster'
  | 'strategy_signal';

export type BuiltinAlertChannel = 'in_app' | 'email' | 'push' | 'sound' | 'toast';

export interface WebhookAlertChannel {
  type: 'webhook';
  url: string;
  label?: string;
  headers?: Record<string, string>;
  [key: string]: unknown;
}

export type AlertChannel =
  | BuiltinAlertChannel
  | string
  | WebhookAlertChannel
  | Record<string, unknown>;

export const DEFAULT_WORKSPACE_WATCHLIST_SYMBOLS: readonly string[] = [
  'AAPL',
  'MSFT',
  'NVDA',
  'TSLA',
  'BTCUSDT',
  'ETHUSDT',
  'XAUUSD',
  'EURUSD',
  'SPY',
] as const;

export const DEFAULT_WORKSPACE_WATCHLIST_NAME = 'Default Watchlist';
export const DEFAULT_CHART_LAYOUT_NAME = 'Default Layout';
export const MAX_WATCHLIST_SYMBOLS = 100;

export interface WorkspaceWatchlist {
  id: string;
  userId: string;
  name: string;
  symbols: string[];
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertWatchlistInput {
  name?: string;
  symbols: string[];
}

export interface WorkspaceChartLayout {
  id: string;
  userId: string;
  name: string;
  symbol: string;
  timeframe: string;
  chartStyle: string;
  indicators: unknown[];
  drawings: unknown[];
  appearance: Record<string, unknown>;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SaveChartLayoutInput {
  id?: string;
  name?: string;
  symbol?: string;
  timeframe?: string;
  chartStyle?: string;
  indicators?: unknown[];
  drawings?: unknown[];
  appearance?: Record<string, unknown>;
  isDefault?: boolean;
  createNew?: boolean;
}

export interface WorkspaceAlert {
  id: string;
  userId: string;
  symbol: string;
  kind: WorkspaceAlertKind;
  condition: Record<string, unknown>;
  channels: AlertChannel[];
  cooldownSeconds: number;
  active: boolean;
  lastTriggeredAt: string | null;
  triggerCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateAlertInput {
  symbol: string;
  kind: WorkspaceAlertKind;
  condition?: Record<string, unknown>;
  channels?: AlertChannel[];
  cooldownSeconds?: number;
  active?: boolean;
  /** Optional convenience fields merged into condition / channels when provided. */
  targetPrice?: number;
  threshold?: number;
  note?: string;
  webhookUrl?: string;
}

export interface UpdateAlertInput {
  symbol?: string;
  kind?: WorkspaceAlertKind;
  condition?: Record<string, unknown>;
  channels?: AlertChannel[];
  cooldownSeconds?: number;
  active?: boolean;
  /** Optional convenience fields merged into condition / channels when provided. */
  targetPrice?: number;
  threshold?: number;
  note?: string | null;
  webhookUrl?: string | null;
}

export interface WorkspaceAlertEvent {
  id: string;
  alertId: string;
  userId: string;
  symbol: string;
  message: string;
  payload: Record<string, unknown>;
  deliveryStatus: string;
  createdAt: string;
}

export interface RecordAlertEventInput {
  alertId: string;
  symbol?: string;
  message: string;
  payload?: Record<string, unknown>;
  deliveryStatus?: string;
}

export interface WorkspaceStrategyScript {
  id: string;
  userId: string;
  name: string;
  language: string;
  sourceCode: string;
  config: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface CreateStrategyScriptInput {
  name: string;
  language?: string;
  sourceCode: string;
  config?: Record<string, unknown>;
}

export interface WorkspaceBacktestRun {
  id: string;
  userId: string;
  strategyId: string | null;
  symbol: string;
  timeframe: string;
  params: Record<string, unknown>;
  metrics: Record<string, unknown>;
  trades: unknown[];
  equityCurve: unknown[];
  zeroLookaheadPassed: boolean;
  createdAt: string;
}

export interface RecordBacktestRunInput {
  strategyId?: string | null;
  symbol: string;
  timeframe: string;
  params?: Record<string, unknown>;
  metrics?: Record<string, unknown>;
  trades?: unknown[];
  equityCurve?: unknown[];
  zeroLookaheadPassed?: boolean;
}

// ============================================================================
// HTTP API Response Envelopes
// ============================================================================

export interface WorkspaceBootstrapResponse {
  ok: true;
  watchlist: WorkspaceWatchlist;
  layouts: WorkspaceChartLayout[];
  activeLayout: WorkspaceChartLayout;
  alerts: WorkspaceAlert[];
  recentAlertEvents: WorkspaceAlertEvent[];
}

export interface WorkspaceWatchlistResponse {
  ok: true;
  watchlist: WorkspaceWatchlist;
}

export interface WorkspaceLayoutsResponse {
  ok: true;
  layouts: WorkspaceChartLayout[];
}

export interface WorkspaceLayoutResponse {
  ok: true;
  layout: WorkspaceChartLayout;
}

export interface WorkspaceStrategiesResponse {
  ok: true;
  strategies: WorkspaceStrategyScript[];
}

export interface WorkspaceStrategyResponse {
  ok: true;
  strategy: WorkspaceStrategyScript;
}

export interface WorkspaceBacktestsResponse {
  ok: true;
  backtests: WorkspaceBacktestRun[];
}

export interface WorkspaceAlertsListResponse {
  ok: true;
  alerts: WorkspaceAlert[];
  events: WorkspaceAlertEvent[];
}

export interface WorkspaceAlertResponse {
  ok: true;
  alert: WorkspaceAlert;
}

export interface WorkspaceAlertEventsResponse {
  ok: true;
  events: WorkspaceAlertEvent[];
}

export interface WorkspaceDeleteResponse {
  ok: true;
}
