import type {
  AgentActionResolutionResponse,
  AgentAuditLogDto,
  AgentAuditLogsResponse,
  AgentFailoverRecord,
  AgentQuotaResponse,
  AgentQuotaSummary,
  AgentSessionDetail,
  AgentSessionDetailResponse,
  AgentSessionMessage,
  AgentSessionSummary,
  AgentSessionsResponse,
  AgentStreamEvent,
  HardenedAgentRunRequest,
  HardenedAgentRunResponse,
  PendingAgentAction,
  PendingAgentActionKind,
  PendingAgentActionStatus,
} from '../../shared/agentTypes';
import type {
  AuthLoginRequest,
  AuthLogoutResponse,
  AuthMeResponse,
  AuthRegisterRequest,
  AuthSessionSummary,
  AuthSessionsResponse,
  AuthSuccessResponse,
  AuthUser,
  ProviderSecretSummary,
  SecretCategory,
  SecretDeleteResponse,
  SecretUpsertRequest,
  SecretUpsertResponse,
  SecretsListResponse,
  UserRole,
} from '../../shared/authTypes';
import type {
  AIProviderInvokeRequest,
  AIProviderInvokeResponse,
  AIProviderTestResponse,
  AgentProviderId,
  AgentProviderTestResponse,
  AgentProviderUpdateRequest,
  AgentProvidersResponse,
  AgentRunRequest,
  AgentRunResponse,
  BigQueryDryRunRequest,
  BigQueryDryRunResponse,
  BigQueryExecuteRequest,
  BigQueryExecuteResponse,
  BigQueryPresetsResponse,
  BigQueryTestResponse,
  CircuitState,
  ConnectionsUpdateRequest,
  FeedProviderId,
  FeedStatus,
  GeminiInvokeRequest,
  GeminiInvokeResponse,
  GeminiTestResponse,
  HealthResponse,
  MarketDetailsResponse,
  MarketFeedStatusSummary,
  MarketHeatmapResponse,
  MarketHistoryResponse,
  MarketOhlcvResponse,
  MarketStatusResponse,
  MarketSymbolsResponse,
  MaskedConnectionsResponse,
  MasterPromptRequest,
  MasterPromptResponse,
  OHLCVBar,
  OpenCodeAutostartResponse,
  OpenCodeInvokeRequest,
  OpenCodeInvokeResponse,
  OpenCodeStatusResponse,
  OpenCodeTestResponse,
  PaperAccountState,
  PaperFirewallConfig,
  PaperManualOrderRequest,
  PaperTradingBot,
  ProviderFeedHealth,
  StrategyBacktestRequest,
  StrategyBacktestResponse,
  StrategyExplainRequest,
  StrategyExplainResponse,
  StrategyRefineRequest,
  StrategyRuleSpec,
  StrategySweepRequest,
  StrategySweepResponse,
  Timeframe,
} from '../../shared/types';
import type {
  BrokerId,
  BrokerMode,
  BrokerModeUpdate,
  CreateTradingBotRequest,
  ExecutionAccountSnapshot,
  ExecutionNotificationEvent,
  FillDto,
  KillSwitchRequest,
  LedgerEntryDto,
  OrderAuditLogDto,
  OrderDto,
  OrderSide,
  OrderStatus,
  OrderSubmitRequest,
  OrderType,
  PositionDto,
  RiskLimitsUpdate,
  SubmitOrderResult,
  TradingAccountDto,
  TradingBotDto,
  TradingBotStatus,
  UpdateTradingBotRequest,
} from '../../shared/executionTypes';
import type {
  AlertChannel,
  CreateAlertInput,
  SaveChartLayoutInput,
  UpdateAlertInput,
  WorkspaceAlert,
  WorkspaceAlertEvent,
  WorkspaceAlertKind,
  WorkspaceAlertResponse,
  WorkspaceAlertsListResponse,
  WorkspaceBacktestsResponse,
  WorkspaceBootstrapResponse,
  WorkspaceDeleteResponse,
  WorkspaceLayoutResponse,
  WorkspaceStrategiesResponse,
  WorkspaceWatchlistResponse,
} from '../../shared/workspaceTypes';

export type {
  AgentActionResolutionResponse,
  AgentAuditLogDto,
  AgentAuditLogsResponse,
  AgentFailoverRecord,
  AgentQuotaResponse,
  AgentQuotaSummary,
  AgentSessionDetail,
  AgentSessionDetailResponse,
  AgentSessionMessage,
  AgentSessionSummary,
  AgentSessionsResponse,
  AgentStreamEvent,
  AlertChannel,
  AuthLoginRequest,
  AuthMeResponse,
  AuthRegisterRequest,
  AuthSessionSummary,
  AuthSessionsResponse,
  AuthSuccessResponse,
  AuthUser,
  BrokerId,
  BrokerMode,
  BrokerModeUpdate,
  CircuitState,
  CreateAlertInput,
  CreateTradingBotRequest,
  ExecutionAccountSnapshot,
  ExecutionNotificationEvent,
  FeedProviderId,
  FeedStatus,
  FillDto,
  HardenedAgentRunRequest,
  HardenedAgentRunResponse,
  KillSwitchRequest,
  LedgerEntryDto,
  MarketFeedStatusSummary,
  MarketStatusResponse,
  OrderAuditLogDto,
  OrderDto,
  OrderSide,
  OrderStatus,
  OrderSubmitRequest,
  OrderType,
  PendingAgentAction,
  PendingAgentActionKind,
  PendingAgentActionStatus,
  PositionDto,
  ProviderFeedHealth,
  ProviderSecretSummary,
  RiskLimitsUpdate,
  SaveChartLayoutInput,
  SecretCategory,
  SecretUpsertRequest,
  SubmitOrderResult,
  TradingAccountDto,
  TradingBotDto,
  TradingBotStatus,
  UpdateAlertInput,
  UpdateTradingBotRequest,
  UserRole,
  WorkspaceAlert,
  WorkspaceAlertEvent,
  WorkspaceAlertKind,
  WorkspaceBootstrapResponse,
};

export interface NotificationFeedItem {
  id: string;
  category?: 'alert' | 'execution' | 'worker';
  type: string;
  userId?: string;
  symbol?: string;
  title?: string;
  message: string;
  severity?: 'info' | 'warning' | 'critical' | 'success';
  deliveryStatus?: string;
  createdAt: string;
  data?: Record<string, unknown>;
}

export interface RecentNotificationsAuditRow extends OrderAuditLogDto {
  symbol?: string;
  side?: string;
  orderType?: string;
  qty?: number;
  avgFillPrice?: number | null;
}

export interface WorkersHealthSummary {
  running: boolean;
  startedAt: string | null;
  alertWorker: {
    running: boolean;
    subscribed: boolean;
    ticksProcessed: number;
    alertsTriggered: number;
    sweepsCompleted: number;
    lastTickAt: string | null;
    lastSweepAt: string | null;
    lastError: string | null;
  };
  forwardTestWorker: {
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
  };
}

export interface RecentNotificationsResponse {
  ok: true;
  alertEvents: WorkspaceAlertEvent[];
  orderAuditLogs: RecentNotificationsAuditRow[];
  items: NotificationFeedItem[];
  workers?: WorkersHealthSummary;
}

export interface ExecutionAccountResponse extends ExecutionAccountSnapshot {
  ok: true;
}

export interface ExecutionSubmitOrderResponse extends SubmitOrderResult {
  ok: boolean;
  error?: string;
  code?: string;
  message?: string;
}

export interface ExecutionKillSwitchResponse {
  ok: true;
  account: TradingAccountDto;
  cancelledOrders: OrderDto[];
  killedBots: TradingBotDto[];
  flattenOrders: OrderDto[];
}

export interface UnauthorizedEvent {
  url: string;
  status: number;
  code?: string;
}

export type UnauthorizedListener = (event: UnauthorizedEvent) => void;

export interface NetworkFailureEvent {
  url: string;
  message: string;
  timestamp: number;
}

export type NetworkFailureListener = (event: NetworkFailureEvent) => void;

const unauthorizedListeners = new Set<UnauthorizedListener>();
const networkFailureListeners = new Set<NetworkFailureListener>();

export function onUnauthorized(listener: UnauthorizedListener): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

export function notifyUnauthorized(event: UnauthorizedEvent): void {
  for (const listener of unauthorizedListeners) {
    try {
      listener(event);
    } catch {
      // Never allow listener failures to swallow API errors
    }
  }
}

export function onNetworkFailure(listener: NetworkFailureListener): () => void {
  networkFailureListeners.add(listener);
  return () => {
    networkFailureListeners.delete(listener);
  };
}

export interface ServiceDegradedEvent {
  /** 503 (backend dependency down) or 429 (rate limited). */
  status: 503 | 429;
  url: string;
  retryAfterSeconds: number;
}

export type ServiceDegradedListener = (event: ServiceDegradedEvent | null) => void;

const serviceDegradedListeners = new Set<ServiceDegradedListener>();
let serviceDegraded = false;

/** Subscribe to 503/429 degradation. The listener receives `null` once the backend answers normally again. */
export function onServiceDegraded(listener: ServiceDegradedListener): () => void {
  serviceDegradedListeners.add(listener);
  return () => {
    serviceDegradedListeners.delete(listener);
  };
}

export function noteResponseHealth(url: string, response: Pick<Response, 'status' | 'ok' | 'headers'>): void {
  let event: ServiceDegradedEvent | null = null;
  if (response.status === 503 || response.status === 429) {
    const raw = Number(response.headers?.get?.('Retry-After'));
    event = {
      status: response.status,
      url,
      retryAfterSeconds: Number.isFinite(raw) && raw > 0 ? Math.min(60, Math.ceil(raw)) : 10,
    };
  } else if (!(response.ok && serviceDegraded)) {
    return;
  }
  serviceDegraded = event !== null;
  for (const listener of serviceDegradedListeners) {
    try {
      listener(event);
    } catch {
      // Never allow listener failures to swallow API errors
    }
  }
}

export function notifyNetworkFailure(event: NetworkFailureEvent): void {
  for (const listener of networkFailureListeners) {
    try {
      listener(event);
    } catch {
      // Never allow listener failures to swallow API errors
    }
  }
}

function shouldNotifyUnauthorized(url: string): boolean {
  const path = url.split('?')[0];
  return path !== '/api/auth/login' && path !== '/api/auth/register';
}

/** Read the server-minted double-submit CSRF cookie (NOT HttpOnly by design). */
export function readCsrfTokenFromCookie(): string | null {
  try {
    const match = document.cookie
      .split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith('tv_ultra_csrf='));
    if (!match) return null;
    const value = decodeURIComponent(match.slice('tv_ultra_csrf='.length));
    return value || null;
  } catch {
    return null;
  }
}

const UNSAFE_HTTP_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Attach the X-CSRF-Token header for cookie-authenticated unsafe requests. */
function withCsrfHeader(
  method: string | undefined,
  headers: Headers,
): void {
  const verb = (method ?? 'GET').toUpperCase();
  if (!UNSAFE_HTTP_METHODS.has(verb)) return;
  if (headers.has('Authorization')) return; // Bearer API clients are server-exempt
  if (headers.has('X-CSRF-Token')) return;
  const token = readCsrfTokenFromCookie();
  if (token) {
    headers.set('X-CSRF-Token', token);
  }
}

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly details?: unknown;

  constructor(message: string, status: number, code?: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

interface ErrorPayload {
  message?: string;
  error?: string;
  code?: string;
  details?: unknown;
}

export async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const hasBody = init?.body !== undefined;
  const headers = new Headers(init?.headers);
  if (hasBody && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  withCsrfHeader(init?.method, headers);

  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      credentials: init?.credentials ?? 'include',
      headers,
    });
  } catch (err) {
    if ((err as Error)?.name !== 'AbortError') {
      notifyNetworkFailure({
        url,
        message: err instanceof Error ? err.message : 'Network request failed',
        timestamp: Date.now(),
      });
    }
    throw err;
  }
  noteResponseHealth(url, response);

  const text = await response.text();
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      if (!response.ok) {
        if (response.status === 401 && shouldNotifyUnauthorized(url)) {
          notifyUnauthorized({ url, status: 401 });
        }
        throw new ApiError(text || `HTTP ${response.status}`, response.status);
      }
      throw new ApiError('Invalid JSON response from server', response.status, 'INVALID_JSON');
    }
  }

  if (!response.ok) {
    const errObj = (parsed && typeof parsed === 'object' ? parsed : {}) as ErrorPayload;
    const message =
      errObj.message || errObj.error || `Request failed with status ${response.status}`;
    const code = errObj.code || errObj.error;
    if (response.status === 401 && shouldNotifyUnauthorized(url)) {
      notifyUnauthorized({ url, status: 401, code });
    }
    throw new ApiError(message, response.status, code, errObj.details);
  }

  return parsed as T;
}

export const apiClient = {
  checkHealth(signal?: AbortSignal): Promise<HealthResponse> {
    return apiFetch<HealthResponse>('/api/health', { signal });
  },

  getMarketStatus(signal?: AbortSignal): Promise<MarketStatusResponse> {
    return apiFetch<MarketStatusResponse>('/api/market/status', { signal });
  },

  getSymbols(
    params?: { q?: string; assetClass?: string; live?: boolean; refresh?: boolean },
    signal?: AbortSignal,
  ): Promise<MarketSymbolsResponse> {
    const qs = new URLSearchParams();
    if (params?.q) qs.set('q', params.q);
    if (params?.assetClass) qs.set('assetClass', params.assetClass);
    if (params?.live !== undefined) qs.set('live', String(params.live));
    if (params?.refresh) qs.set('refresh', 'true');
    const query = qs.toString();
    return apiFetch<MarketSymbolsResponse>(
      `/api/market/symbols${query ? `?${query}` : ''}`,
      { signal },
    );
  },

  getMarketHeatmap(
    params?: { assetClass?: string; live?: boolean; refresh?: boolean },
    signal?: AbortSignal,
  ): Promise<MarketHeatmapResponse> {
    const qs = new URLSearchParams();
    if (params?.assetClass) qs.set('assetClass', params.assetClass);
    if (params?.live !== undefined) qs.set('live', String(params.live));
    if (params?.refresh) qs.set('refresh', 'true');
    const query = qs.toString();
    return apiFetch<MarketHeatmapResponse>(
      `/api/market/heatmap${query ? `?${query}` : ''}`,
      { signal },
    );
  },

  getOHLCV(
    params: {
      symbol: string;
      timeframe: Timeframe;
      limit?: number;
      live?: boolean;
      refresh?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<MarketOhlcvResponse> {
    const qs = new URLSearchParams({
      symbol: params.symbol,
      timeframe: params.timeframe,
    });
    if (params.limit !== undefined) {
      qs.set('limit', String(params.limit));
    }
    if (params.live !== undefined) {
      qs.set('live', String(params.live));
    }
    if (params.refresh) {
      qs.set('refresh', 'true');
    }
    const endpoint =
      params.limit !== undefined && params.limit > 1000
        ? '/api/market/history'
        : '/api/market/ohlcv';
    return apiFetch<MarketOhlcvResponse>(`${endpoint}?${qs.toString()}`, {
      signal,
    });
  },

  getUltraHistory(
    params: {
      symbol: string;
      timeframe: Timeframe;
      limit?: number;
      before?: number;
      from?: number;
      to?: number;
      live?: boolean;
      refresh?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<MarketHistoryResponse> {
    const qs = new URLSearchParams({
      symbol: params.symbol,
      timeframe: params.timeframe,
    });
    if (params.limit !== undefined) qs.set('limit', String(params.limit));
    if (params.before !== undefined) qs.set('before', String(params.before));
    if (params.from !== undefined) qs.set('from', String(params.from));
    if (params.to !== undefined) qs.set('to', String(params.to));
    if (params.live !== undefined) qs.set('live', String(params.live));
    if (params.refresh) qs.set('refresh', 'true');
    return apiFetch<MarketHistoryResponse>(`/api/market/history?${qs.toString()}`, {
      signal,
    });
  },

  getSymbolDetails(
    symbol: string,
    signal?: AbortSignal,
    live?: boolean,
    refresh?: boolean,
  ): Promise<MarketDetailsResponse> {
    const qs = new URLSearchParams({ symbol });
    if (live !== undefined) qs.set('live', String(live));
    if (refresh) qs.set('refresh', 'true');
    return apiFetch<MarketDetailsResponse>(`/api/market/details?${qs.toString()}`, {
      signal,
    });
  },

  getConnections(signal?: AbortSignal): Promise<MaskedConnectionsResponse> {
    return apiFetch<MaskedConnectionsResponse>('/api/connections', { signal });
  },

  saveConnections(payload: ConnectionsUpdateRequest): Promise<MaskedConnectionsResponse> {
    return apiFetch<MaskedConnectionsResponse>('/api/connections', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  getOpenCodeStatus(signal?: AbortSignal): Promise<OpenCodeStatusResponse> {
    return apiFetch<OpenCodeStatusResponse>('/api/opencode/status', { signal });
  },

  autostartOpenCode(port?: number): Promise<OpenCodeAutostartResponse> {
    return apiFetch<OpenCodeAutostartResponse>('/api/opencode/autostart', {
      method: 'POST',
      body: JSON.stringify(port !== undefined ? { port } : {}),
    });
  },

  stopOpenCode(): Promise<{ ok: boolean; stopped: boolean }> {
    return apiFetch<{ ok: boolean; stopped: boolean }>('/api/opencode/stop', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  testOpenCode(): Promise<OpenCodeTestResponse> {
    return apiFetch<OpenCodeTestResponse>('/api/opencode/test', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  invokeOpenCode(payload: OpenCodeInvokeRequest): Promise<OpenCodeInvokeResponse> {
    return apiFetch<OpenCodeInvokeResponse>('/api/opencode/invoke', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  testGemini(): Promise<GeminiTestResponse> {
    return apiFetch<GeminiTestResponse>('/api/gemini/test', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  invokeGemini(payload: GeminiInvokeRequest): Promise<GeminiInvokeResponse> {
    return apiFetch<GeminiInvokeResponse>('/api/gemini/invoke', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  testAIProvider(provider: 'deepseek' | 'byok'): Promise<AIProviderTestResponse> {
    return apiFetch<AIProviderTestResponse>('/api/ai/test', {
      method: 'POST',
      body: JSON.stringify({ provider }),
    });
  },

  invokeAIProvider(payload: AIProviderInvokeRequest): Promise<AIProviderInvokeResponse> {
    return apiFetch<AIProviderInvokeResponse>('/api/ai/invoke', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  getBigQueryPresets(symbol: string, signal?: AbortSignal): Promise<BigQueryPresetsResponse> {
    const qs = new URLSearchParams({ symbol });
    return apiFetch<BigQueryPresetsResponse>(`/api/bigquery/presets?${qs.toString()}`, {
      signal,
    });
  },

  testBigQuery(): Promise<BigQueryTestResponse> {
    return apiFetch<BigQueryTestResponse>('/api/bigquery/test', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  dryRunBigQuery(payload: BigQueryDryRunRequest): Promise<BigQueryDryRunResponse> {
    return apiFetch<BigQueryDryRunResponse>('/api/bigquery/dry-run', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  executeBigQuery(payload: BigQueryExecuteRequest): Promise<BigQueryExecuteResponse> {
    return apiFetch<BigQueryExecuteResponse>('/api/bigquery/execute', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  generateMasterPrompt(payload: MasterPromptRequest): Promise<MasterPromptResponse> {
    return apiFetch<MasterPromptResponse>('/api/strategy/master-prompt', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  refineMasterPrompt(payload: StrategyRefineRequest): Promise<MasterPromptResponse> {
    return apiFetch<MasterPromptResponse>('/api/strategy/refine', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  runStrategyBacktest(payload: StrategyBacktestRequest): Promise<StrategyBacktestResponse> {
    return apiFetch<StrategyBacktestResponse>('/api/strategy/backtest', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  runStrategySweep(payload: StrategySweepRequest): Promise<StrategySweepResponse> {
    return apiFetch<StrategySweepResponse>('/api/strategy/sweep', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  explainStrategyDecision(
    payload: StrategyExplainRequest,
  ): Promise<StrategyExplainResponse> {
    return apiFetch<StrategyExplainResponse>('/api/strategy/explain', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  getPaperState(): Promise<{ ok: boolean; state: PaperAccountState }> {
    return apiFetch<{ ok: boolean; state: PaperAccountState }>('/api/paper/state');
  },

  deployPaperBot(payload: {
    name?: string;
    symbol: string;
    timeframe: Timeframe;
    spec: StrategyRuleSpec;
    approvedMasterPrompt: string;
  }): Promise<{ ok: boolean; bot?: PaperTradingBot; state: PaperAccountState }> {
    return apiFetch<{ ok: boolean; bot?: PaperTradingBot; state: PaperAccountState }>(
      '/api/paper/bots',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
  },

  manualPaperTrade(payload: {
    symbol: string;
    side: 'long' | 'short';
    notionalUsd?: number;
    quantity?: number;
    livePrice: number;
    reason?: string;
  }): Promise<{ ok: boolean; state: PaperAccountState; message?: string }> {
    return apiFetch<{ ok: boolean; state: PaperAccountState; message?: string }>(
      '/api/paper/manual-trade',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
  },

  togglePaperBot(id: string): Promise<{ ok: boolean; state: PaperAccountState }> {
    return apiFetch<{ ok: boolean; state: PaperAccountState }>(
      `/api/paper/bots/${encodeURIComponent(id)}/toggle`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    );
  },

  deletePaperBot(id: string): Promise<{ ok: boolean; state: PaperAccountState }> {
    return apiFetch<{ ok: boolean; state: PaperAccountState }>(
      `/api/paper/bots/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    );
  },

  evaluatePaperBots(payload: {
    symbol: string;
    timeframe: Timeframe;
    bars?: OHLCVBar[];
    livePrice?: number;
  }): Promise<{ ok: boolean; state: PaperAccountState }> {
    return apiFetch<{ ok: boolean; state: PaperAccountState }>('/api/paper/evaluate', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  triggerPaperKillSwitch(
    reason?: string,
    latestPrices?: Record<string, number>,
  ): Promise<{ ok: boolean; state: PaperAccountState }> {
    return apiFetch<{ ok: boolean; state: PaperAccountState }>('/api/paper/kill-switch', {
      method: 'POST',
      body: JSON.stringify({ reason, latestPrices }),
    });
  },

  resetPaperAccount(
    initialCash?: number,
  ): Promise<{ ok: boolean; state: PaperAccountState }> {
    return apiFetch<{ ok: boolean; state: PaperAccountState }>('/api/paper/reset', {
      method: 'POST',
      body: JSON.stringify({ initialCash }),
    });
  },

  placePaperOrder(
    payload: PaperManualOrderRequest,
  ): Promise<{ ok: boolean; state: PaperAccountState }> {
    return apiFetch<{ ok: boolean; state: PaperAccountState }>('/api/paper/order', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  closePaperPosition(payload: {
    botId: string;
    symbol: string;
    exitPrice?: number;
  }): Promise<{ ok: boolean; state: PaperAccountState }> {
    return apiFetch<{ ok: boolean; state: PaperAccountState }>(
      '/api/paper/positions/close',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
  },

  updatePaperBrackets(payload: {
    botId: string;
    symbol: string;
    stopLossPrice?: number;
    takeProfitPrice?: number;
  }): Promise<{ ok: boolean; state: PaperAccountState }> {
    return apiFetch<{ ok: boolean; state: PaperAccountState }>(
      '/api/paper/positions/brackets',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
  },

  updatePaperFirewall(
    payload: Partial<PaperFirewallConfig>,
  ): Promise<{ ok: boolean; state: PaperAccountState }> {
    return apiFetch<{ ok: boolean; state: PaperAccountState }>('/api/paper/firewall', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  getAgentStatus(
    signal?: AbortSignal,
  ): Promise<{
    ok: boolean;
    configured: boolean;
    activeProvider?: AgentProviderId;
    model: string;
    toolCount: number;
  }> {
    return apiFetch<{
      ok: boolean;
      configured: boolean;
      activeProvider?: AgentProviderId;
      model: string;
      toolCount: number;
    }>('/api/agent/status', { signal });
  },

  getAgentProviders(signal?: AbortSignal): Promise<AgentProvidersResponse> {
    return apiFetch<AgentProvidersResponse>('/api/providers', { signal });
  },

  updateAgentProvider(payload: AgentProviderUpdateRequest): Promise<AgentProvidersResponse> {
    return apiFetch<AgentProvidersResponse>('/api/providers', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  testAgentProvider(provider: AgentProviderId): Promise<AgentProviderTestResponse> {
    return apiFetch<AgentProviderTestResponse>(
      `/api/providers/${encodeURIComponent(provider)}/test`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    );
  },

  clearAgentProviderKey(provider: AgentProviderId): Promise<AgentProvidersResponse> {
    return apiFetch<AgentProvidersResponse>(
      `/api/providers/${encodeURIComponent(provider)}/key`,
      { method: 'DELETE' },
    );
  },

  runTradingAgent(
    payload: HardenedAgentRunRequest | AgentRunRequest,
    signal?: AbortSignal,
  ): Promise<HardenedAgentRunResponse> {
    return apiFetch<HardenedAgentRunResponse>('/api/agent/run', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    });
  },

  async streamTradingAgent(
    payload: HardenedAgentRunRequest,
    options: {
      signal?: AbortSignal;
      onEvent: (event: AgentStreamEvent) => void;
    },
  ): Promise<Extract<AgentStreamEvent, { type: 'done' }> | null> {
    const url = '/api/agent/stream';
    let response: Response;
    const streamHeaders = new Headers({
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    });
    withCsrfHeader('POST', streamHeaders);
    try {
      response = await fetch(url, {
        method: 'POST',
        credentials: 'include',
        headers: streamHeaders,
        body: JSON.stringify(payload),
        signal: options.signal,
      });
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') {
        notifyNetworkFailure({
          url,
          message: err instanceof Error ? err.message : 'Agent stream request failed',
          timestamp: Date.now(),
        });
      }
      throw err;
    }

    noteResponseHealth(url, response);
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      let errObj: ErrorPayload = {};
      if (text) {
        try {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed === 'object') {
            errObj = parsed as ErrorPayload;
          }
        } catch {
          // Plain text error body
        }
      }
      const message =
        errObj.message || errObj.error || text || `Agent stream failed (${response.status})`;
      const code = errObj.code || errObj.error;
      if (response.status === 401 && shouldNotifyUnauthorized(url)) {
        notifyUnauthorized({ url, status: 401, code });
      }
      throw new ApiError(message, response.status, code, errObj.details);
    }

    const reader = response.body?.getReader();
    if (!reader) {
      throw new ApiError('Streaming response body unavailable.', 500, 'STREAM_UNAVAILABLE');
    }

    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let doneEvent: Extract<AgentStreamEvent, { type: 'done' }> | null = null;

    const dispatchBlock = (rawBlock: string) => {
      const trimmedBlock = rawBlock.trim();
      if (!trimmedBlock) return;
      let eventName = '';
      const dataLines: string[] = [];
      for (const line of trimmedBlock.split(/\r?\n/)) {
        if (line.startsWith(':')) continue;
        if (line.startsWith('event:')) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length === 0) return;
      const rawData = dataLines.join('\n');
      try {
        const parsed = JSON.parse(rawData) as Record<string, unknown>;
        const eventType =
          typeof parsed.type === 'string' && parsed.type.length > 0
            ? parsed.type
            : eventName;
        if (!eventType) return;
        const ev = { ...parsed, type: eventType } as AgentStreamEvent;
        if (ev.type === 'done') {
          doneEvent = ev;
        }
        options.onEvent(ev);
      } catch {
        // Ignore malformed SSE event chunks
      }
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let boundary = buffer.search(/\r?\n\r?\n/);
        while (boundary !== -1) {
          const block = buffer.slice(0, boundary);
          const sepMatch = /^\r?\n\r?\n/.exec(buffer.slice(boundary));
          const sepLen = sepMatch ? sepMatch[0].length : 2;
          buffer = buffer.slice(boundary + sepLen);
          dispatchBlock(block);
          boundary = buffer.search(/\r?\n\r?\n/);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        dispatchBlock(buffer);
      }
    } finally {
      reader.releaseLock();
    }

    return doneEvent;
  },

  confirmAgentAction(actionId: string): Promise<AgentActionResolutionResponse> {
    return apiFetch<AgentActionResolutionResponse>(
      `/api/agent/confirm/${encodeURIComponent(actionId)}`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    );
  },

  rejectAgentAction(actionId: string): Promise<AgentActionResolutionResponse> {
    return apiFetch<AgentActionResolutionResponse>(
      `/api/agent/reject/${encodeURIComponent(actionId)}`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    );
  },

  getAgentQuota(signal?: AbortSignal): Promise<AgentQuotaResponse> {
    return apiFetch<AgentQuotaResponse>('/api/agent/quota', { signal });
  },

  getAgentSessions(signal?: AbortSignal): Promise<AgentSessionsResponse> {
    return apiFetch<AgentSessionsResponse>('/api/agent/sessions', { signal });
  },

  getAgentSession(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<AgentSessionDetailResponse> {
    return apiFetch<AgentSessionDetailResponse>(
      `/api/agent/sessions/${encodeURIComponent(sessionId)}`,
      { signal },
    );
  },

  deleteAgentSession(sessionId: string): Promise<{ ok: boolean }> {
    return apiFetch<{ ok: boolean }>(
      `/api/agent/sessions/${encodeURIComponent(sessionId)}`,
      { method: 'DELETE' },
    );
  },

  getAgentAuditLogs(signal?: AbortSignal): Promise<AgentAuditLogsResponse> {
    return apiFetch<AgentAuditLogsResponse>('/api/agent/audit-logs', { signal });
  },

  // --------------------------------------------------------------------------
  // Authentication & Session Management
  // --------------------------------------------------------------------------

  getAuthMe(signal?: AbortSignal): Promise<AuthMeResponse> {
    return apiFetch<AuthMeResponse>('/api/auth/me', { signal });
  },

  register(payload: AuthRegisterRequest): Promise<AuthSuccessResponse> {
    return apiFetch<AuthSuccessResponse>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  login(payload: AuthLoginRequest): Promise<AuthSuccessResponse> {
    return apiFetch<AuthSuccessResponse>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  logout(): Promise<AuthLogoutResponse> {
    return apiFetch<AuthLogoutResponse>('/api/auth/logout', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  getSessions(signal?: AbortSignal): Promise<AuthSessionsResponse> {
    return apiFetch<AuthSessionsResponse>('/api/auth/sessions', { signal });
  },

  revokeSession(id: string): Promise<{ ok: boolean }> {
    return apiFetch<{ ok: boolean }>(`/api/auth/sessions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  // --------------------------------------------------------------------------
  // Per-User Encrypted Secrets Vault (AES-256-GCM)
  // --------------------------------------------------------------------------

  getSecrets(signal?: AbortSignal): Promise<SecretsListResponse> {
    return apiFetch<SecretsListResponse>('/api/secrets', { signal });
  },

  saveSecret(payload: SecretUpsertRequest): Promise<SecretUpsertResponse> {
    return apiFetch<SecretUpsertResponse>('/api/secrets', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  deleteSecret(id: string): Promise<SecretDeleteResponse> {
    return apiFetch<SecretDeleteResponse>(`/api/secrets/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  // --------------------------------------------------------------------------
  // Multi-Tenant Workspace Sync (Watchlists, Layouts, Strategies, Backtests)
  // --------------------------------------------------------------------------

  getWorkspaceBootstrap(signal?: AbortSignal): Promise<WorkspaceBootstrapResponse> {
    return apiFetch<WorkspaceBootstrapResponse>('/api/workspace/bootstrap', { signal });
  },

  saveWatchlist(symbols: string[], name?: string): Promise<WorkspaceWatchlistResponse> {
    return apiFetch<WorkspaceWatchlistResponse>('/api/workspace/watchlist', {
      method: 'PUT',
      body: JSON.stringify(name !== undefined ? { symbols, name } : { symbols }),
    });
  },

  saveActiveLayout(layout: SaveChartLayoutInput): Promise<WorkspaceLayoutResponse> {
    return apiFetch<WorkspaceLayoutResponse>('/api/workspace/layouts/active', {
      method: 'PUT',
      body: JSON.stringify(layout),
    });
  },

  getStrategies(signal?: AbortSignal): Promise<WorkspaceStrategiesResponse> {
    return apiFetch<WorkspaceStrategiesResponse>('/api/workspace/strategies', { signal });
  },

  getBacktests(signal?: AbortSignal): Promise<WorkspaceBacktestsResponse> {
    return apiFetch<WorkspaceBacktestsResponse>('/api/workspace/backtests', { signal });
  },

  // --------------------------------------------------------------------------
  // Persistent Alerts & Webhooks
  // --------------------------------------------------------------------------

  getAlerts(signal?: AbortSignal): Promise<WorkspaceAlertsListResponse> {
    return apiFetch<WorkspaceAlertsListResponse>('/api/alerts', { signal });
  },

  createAlert(payload: CreateAlertInput): Promise<WorkspaceAlertResponse> {
    return apiFetch<WorkspaceAlertResponse>('/api/alerts', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  updateAlert(id: string, patch: UpdateAlertInput): Promise<WorkspaceAlertResponse> {
    return apiFetch<WorkspaceAlertResponse>(`/api/alerts/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },

  deleteAlert(id: string): Promise<WorkspaceDeleteResponse> {
    return apiFetch<WorkspaceDeleteResponse>(`/api/alerts/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  // --------------------------------------------------------------------------
  // 24/7 Server-Side Real-Time Notifications & Audit Feed
  // --------------------------------------------------------------------------

  getRecentNotifications(
    limit = 50,
    signal?: AbortSignal,
  ): Promise<RecentNotificationsResponse> {
    const qs = new URLSearchParams({ limit: String(limit) });
    return apiFetch<RecentNotificationsResponse>(`/api/notifications/recent?${qs.toString()}`, {
      signal,
    });
  },

  getWorkersStatus(
    signal?: AbortSignal,
  ): Promise<{ ok: true; workers: WorkersHealthSummary }> {
    return apiFetch<{ ok: true; workers: WorkersHealthSummary }>('/api/notifications/workers', {
      signal,
    });
  },

  // --------------------------------------------------------------------------
  // Institutional OMS Execution, Risk Controls, Kill Switch, Ledger & Bots
  // --------------------------------------------------------------------------

  getExecutionAccount(
    params?: { accountId?: string; limit?: number },
    signal?: AbortSignal,
  ): Promise<ExecutionAccountResponse> {
    const qs = new URLSearchParams();
    if (params?.accountId) qs.set('accountId', params.accountId);
    if (params?.limit !== undefined) qs.set('limit', String(params.limit));
    const query = qs.toString();
    return apiFetch<ExecutionAccountResponse>(
      `/api/execution/account${query ? `?${query}` : ''}`,
      { signal },
    );
  },

  submitExecutionOrder(payload: OrderSubmitRequest): Promise<ExecutionSubmitOrderResponse> {
    return apiFetch<ExecutionSubmitOrderResponse>('/api/execution/orders', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  cancelExecutionOrder(orderId: string): Promise<{ ok: true; order: OrderDto }> {
    return apiFetch<{ ok: true; order: OrderDto }>(
      `/api/execution/orders/${encodeURIComponent(orderId)}`,
      { method: 'DELETE' },
    );
  },

  updateExecutionRisk(
    payload: RiskLimitsUpdate & { accountId?: string },
  ): Promise<{ ok: true; account: TradingAccountDto }> {
    return apiFetch<{ ok: true; account: TradingAccountDto }>('/api/execution/risk', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  },

  triggerExecutionKillSwitch(
    payload: KillSwitchRequest & { latestPrices?: Record<string, number> },
  ): Promise<ExecutionKillSwitchResponse> {
    return apiFetch<ExecutionKillSwitchResponse>('/api/execution/kill-switch', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  switchExecutionBrokerMode(
    payload: BrokerModeUpdate & { accountId?: string },
  ): Promise<{ ok: true; account: TradingAccountDto }> {
    return apiFetch<{ ok: true; account: TradingAccountDto }>('/api/execution/broker-mode', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  },

  getExecutionLedger(
    params?: { accountId?: string; limit?: number },
    signal?: AbortSignal,
  ): Promise<{ ok: true; ledger: LedgerEntryDto[] }> {
    const qs = new URLSearchParams();
    if (params?.accountId) qs.set('accountId', params.accountId);
    if (params?.limit !== undefined) qs.set('limit', String(params.limit));
    const query = qs.toString();
    return apiFetch<{ ok: true; ledger: LedgerEntryDto[] }>(
      `/api/execution/ledger${query ? `?${query}` : ''}`,
      { signal },
    );
  },

  getExecutionAuditLogs(
    params?: { accountId?: string; orderId?: string; limit?: number },
    signal?: AbortSignal,
  ): Promise<{ ok: true; auditLogs: OrderAuditLogDto[] }> {
    const qs = new URLSearchParams();
    if (params?.accountId) qs.set('accountId', params.accountId);
    if (params?.orderId) qs.set('orderId', params.orderId);
    if (params?.limit !== undefined) qs.set('limit', String(params.limit));
    const query = qs.toString();
    return apiFetch<{ ok: true; auditLogs: OrderAuditLogDto[] }>(
      `/api/execution/audit-logs${query ? `?${query}` : ''}`,
      { signal },
    );
  },

  listExecutionBots(
    accountId?: string,
    signal?: AbortSignal,
  ): Promise<{ ok: true; bots: TradingBotDto[] }> {
    const qs = new URLSearchParams();
    if (accountId) qs.set('accountId', accountId);
    const query = qs.toString();
    return apiFetch<{ ok: true; bots: TradingBotDto[] }>(
      `/api/execution/bots${query ? `?${query}` : ''}`,
      { signal },
    );
  },

  createExecutionBot(
    payload: CreateTradingBotRequest,
  ): Promise<{ ok: true; bot: TradingBotDto }> {
    return apiFetch<{ ok: true; bot: TradingBotDto }>('/api/execution/bots', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  updateExecutionBot(
    id: string,
    payload: UpdateTradingBotRequest,
  ): Promise<{ ok: true; bot: TradingBotDto }> {
    return apiFetch<{ ok: true; bot: TradingBotDto }>(
      `/api/execution/bots/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      },
    );
  },

  deleteExecutionBot(id: string): Promise<{ ok: true }> {
    return apiFetch<{ ok: true }>(`/api/execution/bots/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },
};
