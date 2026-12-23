import { create } from 'zustand';
import type {
  AIChartAction,
  AIMessage,
  AIRangeSelection,
  AgentProviderId,
  AgentProviderSummary,
  AssetClass,
  BacktestReport,
  BigQueryDryRunResponse,
  BigQueryExecuteResponse,
  BottomTab,
  ChartOverlayData,
  ChartStyle,
  ConnectionStatuses,
  ConnectionsTab,
  DateRangePreset,
  DrawingObject,
  DrawingPoint,
  DrawingStyleTemplate,
  DrawingToolId,
  DrawingToolType,
  FeedStatus,
  IndicatorConfig,
  IndicatorType,
  LiveBarTickEvent,
  LiveQuoteTickEvent,
  LoadedBacktestStrategy,
  MarketStatusResponse,
  MarketStreamStatus,
  MasterPromptDraft,
  OHLCVBar,
  OpenCodeProviderModel,
  PaperAccountState,
  PriceAlert,
  ProviderConnectionStatus,
  ProviderFeedHealth,
  RightTab,
  ScaleMode,
  StrategyAIProvider,
  SymbolInfo,
  ThemeMode,
  Timeframe,
  WorkspaceView,
} from '../../shared/types';
import {
  ApiError,
  apiClient,
  readCsrfTokenFromCookie,
  type AlertChannel,
  type CreateAlertInput,
  type WorkspaceAlert as ServerWorkspaceAlert,
  type WorkspaceAlertKind,
} from '../lib/apiClient';
import {
  onMarketStreamFeedStatus,
  type MarketStreamFeedStatusPayload,
} from '../lib/marketStream';
import {
  inferTickSize,
  isPositionTool,
  normalizePositionGeometry,
  syncPositionDrawing,
} from '../lib/drawingPosition';
import { INDICATOR_CATALOG } from '../lib/indicators';
import { useAuthStore } from './authStore';

export interface WorkspacePriceAlert extends PriceAlert {
  kind?: WorkspaceAlertKind;
  active?: boolean;
  channels?: AlertChannel[];
  webhookUrl?: string;
  volatilityThreshold?: number;
  cooldownSeconds?: number;
  triggerCount?: number;
  lastTriggeredAt?: string | null;
  pending?: boolean;
}

export type { AlertChannel, WorkspaceAlertKind };

export type {
  AIMessage,
  AIRangeSelection,
  AssetClass,
  BigQueryDryRunResponse,
  BigQueryExecuteResponse,
  BottomTab,
  ChartOverlayData,
  ChartStyle,
  ConnectionStatuses,
  ConnectionsTab,
  DateRangePreset,
  DrawingObject,
  DrawingPoint,
  DrawingStyleTemplate,
  DrawingToolId,
  DrawingToolType,
  FeedStatus,
  IndicatorConfig,
  IndicatorType,
  LiveBarTickEvent,
  LiveQuoteTickEvent,
  MarketStatusResponse,
  MarketStreamStatus,
  OHLCVBar,
  OpenCodeProviderModel,
  PriceAlert,
  ProviderConnectionStatus,
  ProviderFeedHealth,
  RightTab,
  ScaleMode,
  SymbolInfo,
  ThemeMode,
  Timeframe,
};

const STORAGE_THEME_KEY = 'tv_theme';
const STORAGE_WATCHLIST_KEY = 'tv_watchlist';
const MAX_HISTORY_STACK = 50;
const MAX_ULTRA_CHART_BARS = 40_000;

function mergeBarsChronological(existing: OHLCVBar[], incoming: OHLCVBar[]): OHLCVBar[] {
  if (existing.length === 0) return incoming.slice(-MAX_ULTRA_CHART_BARS);
  if (incoming.length === 0) return existing;
  const map = new Map<number, OHLCVBar>();
  for (const b of existing) map.set(b.time, b);
  for (const b of incoming) map.set(b.time, b);
  return Array.from(map.values())
    .sort((a, b) => a.time - b.time)
    .slice(-MAX_ULTRA_CHART_BARS);
}

const TIMEFRAME_SECONDS_MAP: Record<Timeframe, number> = {
  '1m': 60,
  '5m': 300,
  '15m': 900,
  '1h': 3600,
  '4h': 14400,
  '1D': 86400,
  '1W': 604800,
  '1M': 2592000,
};

function evaluateAlertsForPrice(
  alerts: WorkspacePriceAlert[],
  symUpper: string,
  livePrice: number,
): WorkspacePriceAlert[] {
  let changed = false;
  const next = alerts.map((a) => {
    if (
      a.triggered ||
      a.active === false ||
      a.kind === 'volatility_cluster' ||
      a.kind === 'strategy_signal' ||
      a.symbol.toUpperCase() !== symUpper
    ) {
      return a;
    }
    const hit =
      (a.condition === 'above' && livePrice >= a.targetPrice) ||
      (a.condition === 'below' && livePrice <= a.targetPrice);
    if (!hit) return a;
    changed = true;
    return { ...a, triggered: true };
  });
  return changed ? next : alerts;
}

const VALID_TIMEFRAMES = new Set<Timeframe>(['1m', '5m', '15m', '1h', '4h', '1D', '1W', '1M']);
const VALID_CHART_STYLES = new Set<ChartStyle>([
  'candles',
  'hollow_candles',
  'bars',
  'line',
  'area',
]);

function isValidIndicatorConfig(value: unknown): value is IndicatorConfig {
  if (!value || typeof value !== 'object') return false;
  const ind = value as Partial<IndicatorConfig>;
  return (
    typeof ind.instanceId === 'string' &&
    ind.instanceId.length > 0 &&
    typeof ind.id === 'string' &&
    typeof ind.name === 'string' &&
    (ind.pane === 'main' || ind.pane === 'sub') &&
    typeof ind.visible === 'boolean' &&
    typeof ind.color === 'string' &&
    Boolean(ind.params && typeof ind.params === 'object')
  );
}

function extractWebhookUrl(channels: AlertChannel[] | undefined): string | undefined {
  if (!Array.isArray(channels)) return undefined;
  for (const ch of channels) {
    if (typeof ch === 'string') {
      const trimmed = ch.trim();
      if (trimmed.toLowerCase().startsWith('webhook:')) {
        return trimmed.slice('webhook:'.length).trim();
      }
      if (/^https?:\/\//i.test(trimmed)) {
        return trimmed;
      }
    } else if (ch && typeof ch === 'object') {
      const rec = ch as Record<string, unknown>;
      const candidate = rec.url ?? rec.webhookUrl ?? rec.endpoint;
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        return candidate.trim();
      }
    }
  }
  return undefined;
}

function mapServerAlertToWorkspaceAlert(row: ServerWorkspaceAlert): WorkspacePriceAlert {
  const cond = row.condition ?? {};
  const rawPrice = Number(cond.targetPrice ?? cond.price ?? 0);
  const targetPrice = Number.isFinite(rawPrice) ? rawPrice : 0;
  const rawVol = Number(cond.threshold ?? cond.zScore ?? cond.volatilityThreshold ?? NaN);
  const volatilityThreshold = Number.isFinite(rawVol) ? rawVol : undefined;
  const note =
    typeof cond.note === 'string' && cond.note.trim().length > 0
      ? cond.note.trim()
      : typeof cond.message === 'string' && cond.message.trim().length > 0
        ? cond.message.trim()
        : undefined;

  return {
    id: row.id,
    symbol: row.symbol.toUpperCase(),
    condition: row.kind === 'price_below' ? 'below' : 'above',
    kind: row.kind,
    targetPrice,
    volatilityThreshold,
    note,
    channels: Array.isArray(row.channels) ? row.channels : ['in_app'],
    webhookUrl: extractWebhookUrl(row.channels),
    cooldownSeconds: row.cooldownSeconds,
    active: row.active,
    triggerCount: row.triggerCount,
    lastTriggeredAt: row.lastTriggeredAt,
    createdAt: row.createdAt,
    triggered: Boolean(row.lastTriggeredAt || row.triggerCount > 0),
  };
}

export const DEFAULT_WATCHLIST_TICKERS: readonly string[] = [
  'SPX',
  'NDX',
  'DJI',
  'XAUUSD',
  'XAGUSD',
  'EURUSD',
  'GBPUSD',
  'USDJPY',
  'AAPL',
  'TSLA',
  'NFLX',
  'NVDA',
  'MSFT',
  'BTCUSDT',
  'ETHUSDT',
];

const STORAGE_DRAWING_TEMPLATES_KEY = 'tv_ultra_drawing_templates_v1';
const STORAGE_DRAWING_DEFAULTS_KEY = 'tv_ultra_drawing_defaults_v1';
const STORAGE_DRAWINGS_KEY = 'tv_ultra_drawings_v1';
const DRAWINGS_SCHEMA_VERSION = 1;
const DRAWINGS_PERSIST_DELAY_MS = 250;
const MAX_PERSISTED_DRAWINGS = 2_000;

export const BUILTIN_DRAWING_TEMPLATES: readonly DrawingStyleTemplate[] = [
  {
    id: 'tpl-ict-fvg-bull',
    name: 'ICT Bullish FVG / Demand',
    tool: 'any',
    color: '#089981',
    lineWidth: 1,
    lineStyle: 'solid',
    borderColor: '#089981',
    borderWidth: 1,
    borderStyle: 'solid',
    showBorder: true,
    fillColor: '#089981',
    fillOpacity: 0.2,
    showFill: true,
    showMidline: true,
    extendRight: true,
  },
  {
    id: 'tpl-ict-ob-bear',
    name: 'ICT Bearish Supply / OB',
    tool: 'any',
    color: '#f23645',
    lineWidth: 1,
    lineStyle: 'solid',
    borderColor: '#f23645',
    borderWidth: 1,
    borderStyle: 'solid',
    showBorder: true,
    fillColor: '#f23645',
    fillOpacity: 0.2,
    showFill: true,
    showMidline: true,
    extendRight: true,
  },
  {
    id: 'tpl-gold-ote-fib',
    name: 'Golden OTE Institutional Fib',
    tool: 'fib',
    color: '#eab308',
    lineWidth: 2,
    lineStyle: 'solid',
    fillColor: '#eab308',
    fillOpacity: 0.16,
    showFill: true,
    extendRight: true,
    fibLevels: [0, 0.382, 0.5, 0.618, 0.705, 0.786, 1],
  },
  {
    id: 'tpl-liquidity-ray',
    name: 'Liquidity Sweep Level (Dashed)',
    tool: 'any',
    color: '#38bdf8',
    lineWidth: 2,
    lineStyle: 'dashed',
    extendRight: true,
    arrowEnd: true,
    showPriceLabels: true,
  },
  {
    id: 'tpl-dotted-session-box',
    name: 'Session Killzone (Dotted Border)',
    tool: 'any',
    color: '#a855f7',
    lineWidth: 2,
    lineStyle: 'dotted',
    borderColor: '#a855f7',
    borderWidth: 2,
    borderStyle: 'dotted',
    showBorder: true,
    fillColor: '#a855f7',
    fillOpacity: 0.12,
    showFill: true,
    showMidline: false,
  },
  {
    id: 'tpl-clean-borderless-zone',
    name: 'Clean Borderless Institutional Zone',
    tool: 'any',
    color: '#2962ff',
    lineWidth: 1,
    lineStyle: 'solid',
    borderColor: '#2962ff',
    borderWidth: 0,
    showBorder: false,
    fillColor: '#2962ff',
    fillOpacity: 0.18,
    showFill: true,
    showMidline: true,
  },
];

function readInitialDrawingTemplates(): DrawingStyleTemplate[] {
  const raw = safeGetStorage(STORAGE_DRAWING_TEMPLATES_KEY);
  if (!raw) return [...BUILTIN_DRAWING_TEMPLATES];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      return parsed as DrawingStyleTemplate[];
    }
  } catch {
    // Fall back to built-in templates
  }
  return [...BUILTIN_DRAWING_TEMPLATES];
}

function readInitialDefaultToolStyles(): Record<string, Partial<DrawingStyleTemplate>> {
  const raw = safeGetStorage(STORAGE_DRAWING_DEFAULTS_KEY);
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, Partial<DrawingStyleTemplate>>;
    }
  } catch {
    // Ignore malformed local storage
  }
  return {};
}

function isValidStoredDrawing(value: unknown): value is DrawingObject {
  if (!value || typeof value !== 'object') return false;
  const d = value as Partial<DrawingObject>;
  const tool = d.tool as string | undefined;
  return (
    typeof d.id === 'string' &&
    d.id.length > 0 &&
    typeof tool === 'string' &&
    tool !== 'crosshair' &&
    tool !== 'ai-range' &&
    typeof d.symbol === 'string' &&
    typeof d.timeframe === 'string' &&
    Array.isArray(d.points) &&
    d.points.length > 0 &&
    d.points.every(
      (p) =>
        p &&
        typeof p.time === 'number' &&
        Number.isFinite(p.time) &&
        typeof p.price === 'number' &&
        Number.isFinite(p.price),
    ) &&
    typeof d.color === 'string'
  );
}

/**
 * Restore drawings from localStorage and migrate legacy two-anchor position
 * drawings into the three-anchor model. Corrupt entries are dropped instead of
 * breaking the chart.
 */
function readInitialDrawings(): DrawingObject[] {
  const raw = safeGetStorage(STORAGE_DRAWINGS_KEY);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { drawings?: unknown }).drawings)
        ? (parsed as { drawings: unknown[] }).drawings
        : null;
    if (!list) return [];
    return list
      .filter(isValidStoredDrawing)
      .slice(-MAX_PERSISTED_DRAWINGS)
      .map((drawing) =>
        isPositionTool(drawing.tool) ? syncPositionDrawing(drawing) : drawing,
      );
  } catch {
    // Ignore malformed local storage
  }
  return [];
}

function safeGetStorage(key: string): string | null {
  try {
    if (typeof globalThis.localStorage === 'undefined') return null;
    return globalThis.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSetStorage(key: string, value: string): void {
  try {
    if (typeof globalThis.localStorage === 'undefined') return;
    globalThis.localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota or SSR/test environment errors
  }
}

function safeRemoveStorage(key: string): void {
  try {
    if (typeof globalThis.localStorage === 'undefined') return;
    globalThis.localStorage.removeItem(key);
  } catch {
    // Ignore storage errors
  }
}

function readInitialTheme(): ThemeMode {
  const stored = safeGetStorage(STORAGE_THEME_KEY);
  return stored === 'light' ? 'light' : 'dark';
}

function readInitialWatchlistTickers(): string[] {
  const raw = safeGetStorage(STORAGE_WATCHLIST_KEY);
  if (!raw) return [...DEFAULT_WATCHLIST_TICKERS];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const cleaned = parsed
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((s) => s.trim().toUpperCase());
      if (cleaned.length > 0) {
        return Array.from(new Set(cleaned));
      }
    }
  } catch {
    // Fall back to default watchlist
  }
  return [...DEFAULT_WATCHLIST_TICKERS];
}

function applyThemeToDom(theme: ThemeMode): void {
  try {
    if (typeof globalThis.document === 'undefined') return;
    const root = globalThis.document.documentElement;
    root.setAttribute('data-theme', theme);
    root.classList.toggle('dark', theme === 'dark');
  } catch {
    // Ignore in non-DOM test environments
  }
}

function resolveWatchlistFromCatalog(
  tickers: string[],
  catalog: SymbolInfo[],
): SymbolInfo[] {
  const bySymbol = new Map<string, SymbolInfo>();
  for (const item of catalog) {
    bySymbol.set(item.symbol.toUpperCase(), item);
  }
  const result: SymbolInfo[] = [];
  for (const ticker of tickers) {
    const found = bySymbol.get(ticker.toUpperCase());
    if (found) {
      result.push(found);
    }
  }
  return result;
}

function pushUndoSnapshot(
  stack: DrawingObject[][],
  snapshot: DrawingObject[],
): DrawingObject[][] {
  const next = [...stack, snapshot.map((d) => ({ ...d, points: d.points.map((p) => ({ ...p })) }))];
  if (next.length > MAX_HISTORY_STACK) {
    return next.slice(next.length - MAX_HISTORY_STACK);
  }
  return next;
}

let barsRequestSeq = 0;
let activeBarsAbort: AbortController | null = null;
let indicatorSeq = 0;
let isHydratingFromServer = false;
let hydrateServerPromise: Promise<void> | null = null;
let layoutSyncTimer: ReturnType<typeof setTimeout> | null = null;
let watchlistSyncTimer: ReturnType<typeof setTimeout> | null = null;

const LAYOUT_SYNC_DELAY_MS = 350;
const WATCHLIST_SYNC_DELAY_MS = 200;

export interface WorkspaceState {
  // Market & Chart
  symbol: string;
  symbolInfo: SymbolInfo | null;
  timeframe: Timeframe;
  chartStyle: ChartStyle;
  scaleMode: ScaleMode;
  autoScale: boolean;
  dateRange: DateRangePreset;
  theme: ThemeMode;
  timezone: string;
  bars: OHLCVBar[];
  barsSource: 'live' | 'delayed' | 'unavailable' | 'seeded' | null;
  liveMarketData: boolean;
  liveDataEnabled: boolean;
  feedStatus: FeedStatus;
  feedProvider: string | null;
  feedReason: string | null;
  staleSince: number | null;
  overallFeedStatus: FeedStatus;
  providerHealth: ProviderFeedHealth[];
  liveSymbolsCount: number;
  staleSymbolsCount: number;
  unavailableSymbolsCount: number;
  marketStatusUpdatedAt: number | null;
  streamStatus: MarketStreamStatus;
  seriesRevision: number;
  liveTickCount: number;
  tickFlashBySymbol: Record<string, { dir: 'up' | 'down'; at: number }>;
  lastDataUpdatedAt: string | null;
  loadingBars: boolean;
  marketError: string | null;
  hoveredBar: OHLCVBar | null;
  compareSymbols: string[];

  // Watchlist & Catalog
  catalogSymbols: SymbolInfo[];
  watchlist: SymbolInfo[];
  watchlistTickers: string[];
  loadingWatchlist: boolean;

  // Indicators & Drawings
  indicators: IndicatorConfig[];
  drawings: DrawingObject[];
  selectedDrawingId: string | null;
  drawingSettingsId: string | null;
  drawingTemplates: DrawingStyleTemplate[];
  defaultToolStyles: Record<string, Partial<DrawingStyleTemplate>>;
  activeTool: DrawingToolId;
  magnetMode: boolean;
  keepDrawing: boolean;
  lockDrawings: boolean;
  hideDrawings: boolean;
  undoStack: DrawingObject[][];
  redoStack: DrawingObject[][];

  // Overlays, AI & BigQuery
  chartOverlay: ChartOverlayData | null;
  overlayVisible: boolean;
  aiRangeSelection: AIRangeSelection | null;
  connectionStatuses: ConnectionStatuses;
  activeAgentProvider: AgentProviderId;
  agentProviders: AgentProviderSummary[];
  opencodeModels: OpenCodeProviderModel[];
  opencodeSelectedModel: { providerID: string; modelID: string } | null;

  // Shell Chrome & Modals
  activeWorkspaceView: WorkspaceView;
  activeRightTab: RightTab;
  rightPanelWidth: number;
  bottomDrawerOpen: boolean;
  bottomDrawerHeight: number;
  activeBottomTab: BottomTab;
  connectionsModalOpen: boolean;
  connectionsTab: ConnectionsTab;
  symbolSearchOpen: boolean;
  compareModalMode: boolean;
  indicatorsModalOpen: boolean;
  chartSettingsOpen: boolean;
  mainMenuOpen: boolean;
  showGrid: boolean;
  showBidAskPill: boolean;

  // Alerts, AI & BigQuery Studio shared state
  workspaceHydrated: boolean;
  alerts: WorkspacePriceAlert[];
  alertsError: string | null;
  aiMessages: AIMessage[];
  bqSql: string;
  bqResult: BigQueryExecuteResponse | null;
  bqDryRun: BigQueryDryRunResponse | null;
  bqError: string | null;
  bqLoading: boolean;

  // Strategy Backtester, Loaded Strategy & Live Demo Forward Test state
  masterPromptDraft: MasterPromptDraft | null;
  backtestReport: BacktestReport | null;
  loadedStrategy: LoadedBacktestStrategy | null;
  forwardTestActive: boolean;
  forwardTestStartedAt: string | null;
  forwardTestAiProvider: StrategyAIProvider;
  backtestMarkersVisible: boolean;
  selectedBacktestTradeNumber: number | null;
  paperAccount: PaperAccountState | null;

  // Ultra History Pagination, Pro Overlays, Bar Replay & Chart Interrogation state
  hasMoreHistory: boolean;
  loadingMoreHistory: boolean;
  showVolumeProfile: boolean;
  showSmcOverlay: boolean;
  showSessionsOverlay: boolean;
  chartWhyInspectMode: boolean;
  inspectedBarIndex: number | null;
  bottomDrawerExpanded: boolean;
  goToDateTimestamp: number | null;
  replayActive: boolean;
  replayIndex: number;
  replayPlaying: boolean;
  replaySpeedMs: number;

  // Actions
  hydrateFromServer: () => Promise<void>;
  resetForLogout: () => void;
  initializeWorkspace: () => Promise<void>;
  setSymbol: (symbol: string) => Promise<void>;
  setTimeframe: (timeframe: Timeframe) => Promise<void>;
  loadChartData: (symbol?: string, timeframe?: Timeframe) => Promise<void>;
  loadMoreHistory: (chunkSize?: number) => Promise<number>;
  loadDeepHistory: (targetBars: number) => Promise<void>;
  setLiveMarketData: (live: boolean) => Promise<void>;
  setStreamStatus: (status: MarketStreamStatus) => void;
  applyMarketFeedStatus: (payload: MarketStreamFeedStatusPayload) => void;
  refreshMarketStatus: () => Promise<void>;
  applyLiveBarTick: (event: LiveBarTickEvent) => void;
  applyLiveQuoteTick: (tick: LiveQuoteTickEvent) => void;
  refreshLivePrices: () => Promise<void>;
  setChartStyle: (style: ChartStyle) => void;
  setScaleMode: (mode: ScaleMode) => void;
  setAutoScale: (auto: boolean) => void;
  toggleAutoScale: () => void;
  setDateRange: (range: DateRangePreset) => void;
  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;
  setTimezone: (tz: string) => void;
  setHoveredBar: (bar: OHLCVBar | null) => void;
  addCompareSymbol: (symbol: string) => void;
  removeCompareSymbol: (symbol: string) => void;

  loadWatchlist: () => Promise<void>;
  addToWatchlist: (symbol: string) => Promise<void>;
  removeFromWatchlist: (symbol: string) => void;

  addIndicator: (ind: Omit<IndicatorConfig, 'instanceId'> & { instanceId?: string }) => void;
  toggleIndicatorVisibility: (instanceId: string) => void;
  updateIndicatorParams: (instanceId: string, params: Record<string, number>) => void;
  removeIndicator: (instanceId: string) => void;

  setActiveTool: (tool: DrawingToolId) => void;
  addDrawing: (drawing: DrawingObject) => void;
  updateDrawing: (
    id: string,
    patch: Partial<DrawingObject>,
    options?: { skipUndo?: boolean; replace?: boolean },
  ) => void;
  selectDrawing: (id: string | null) => void;
  openDrawingSettings: (id: string | null) => void;
  saveDrawingTemplate: (name: string, fromDrawing: DrawingObject) => void;
  deleteDrawingTemplate: (templateId: string) => void;
  applyDrawingTemplate: (drawingId: string, templateId: string) => void;
  setDefaultToolStyle: (tool: string, patch: Partial<DrawingStyleTemplate>) => void;
  reorderDrawing: (id: string, direction: 'front' | 'back') => void;
  deleteSelectedDrawing: () => void;
  removeAllDrawings: () => void;
  toggleMagnetMode: () => void;
  toggleKeepDrawing: () => void;
  toggleLockDrawings: () => void;
  toggleHideDrawings: () => void;
  undo: () => void;
  redo: () => void;

  setChartOverlay: (overlay: ChartOverlayData | null) => void;
  setOverlayVisible: (visible: boolean) => void;
  setAIRangeSelection: (selection: AIRangeSelection | null) => void;
  setConnectionStatus: (
    provider: keyof ConnectionStatuses,
    status: ProviderConnectionStatus,
  ) => void;
  setConnectionStatuses: (patch: Partial<ConnectionStatuses>) => void;
  setOpenCodeModels: (models: OpenCodeProviderModel[]) => void;
  setOpenCodeSelectedModel: (
    model: { providerID: string; modelID: string } | null,
  ) => Promise<void>;

  setActiveWorkspaceView: (view: WorkspaceView) => void;
  toggleHeatmapView: () => void;
  setActiveRightTab: (tab: RightTab) => void;
  toggleRightTab: (tab: Exclude<RightTab, null>) => void;
  setRightPanelWidth: (width: number) => void;
  setBottomDrawerOpen: (open: boolean) => void;
  toggleBottomDrawer: () => void;
  setBottomDrawerHeight: (height: number) => void;
  setActiveBottomTab: (tab: BottomTab) => void;
  openConnectionsModal: (tab?: ConnectionsTab) => void;
  closeConnectionsModal: () => void;
  setConnectionsModalOpen: (open: boolean, tab?: ConnectionsTab) => void;
  setConnectionsTab: (tab: ConnectionsTab) => void;
  setSymbolSearchOpen: (open: boolean, compareMode?: boolean) => void;
  setIndicatorsModalOpen: (open: boolean) => void;
  setChartSettingsOpen: (open: boolean) => void;
  setMainMenuOpen: (open: boolean) => void;
  setShowGrid: (show: boolean) => void;
  setShowBidAskPill: (show: boolean) => void;
  addAlert: (alert: Omit<PriceAlert, 'id' | 'createdAt' | 'triggered'>) => void;
  removeAlert: (id: string) => void;
  refreshAlerts: () => Promise<void>;
  createPersistedAlert: (input: {
    symbol: string;
    kind: WorkspaceAlertKind;
    targetPrice?: number;
    threshold?: number;
    note?: string;
    webhookUrl?: string;
    cooldownSeconds?: number;
  }) => Promise<boolean>;
  toggleAlertActive: (id: string) => Promise<boolean>;
  deletePersistedAlert: (id: string) => Promise<boolean>;
  clearAlertsError: () => void;
  appendAIMessage: (msg: AIMessage) => void;
  clearAIMessages: () => void;
  setBqSql: (sql: string) => void;
  setBqResult: (res: BigQueryExecuteResponse | null) => void;
  setBqDryRun: (res: BigQueryDryRunResponse | null) => void;
  setBqError: (err: string | null) => void;
  setBqLoading: (loading: boolean) => void;
  refreshConnectionsStatus: () => Promise<void>;
  refreshAgentProviders: () => Promise<void>;
  setActiveAgentProvider: (provider: AgentProviderId) => Promise<void>;
  setMasterPromptDraft: (draft: MasterPromptDraft | null) => void;
  setBacktestReport: (report: BacktestReport | null) => void;
  setLoadedStrategy: (strategy: LoadedBacktestStrategy | null) => void;
  startForwardTest: (strategyOverride?: LoadedBacktestStrategy, aiProvider?: StrategyAIProvider) => Promise<void>;
  stopForwardTest: () => void;
  setForwardTestAiProvider: (provider: StrategyAIProvider) => void;
  setBacktestMarkersVisible: (visible: boolean) => void;
  setSelectedBacktestTradeNumber: (tradeNumber: number | null) => void;
  setPaperAccount: (account: PaperAccountState | null) => void;
  refreshPaperAccount: () => Promise<void>;
  executeAIChartActions: (actions: AIChartAction[]) => Promise<void>;
  toggleVolumeProfile: () => void;
  toggleSmcOverlay: () => void;
  toggleSessionsOverlay: () => void;
  setChartWhyInspectMode: (enabled: boolean) => void;
  setInspectedBarIndex: (idx: number | null) => void;
  toggleBottomDrawerExpanded: () => void;
  setGoToDateTimestamp: (ts: number | null) => void;
  startReplay: (startIndex?: number) => void;
  stopReplay: () => void;
  stepReplay: (delta?: number) => void;
  setReplayIndex: (idx: number) => void;
  setReplayPlaying: (playing: boolean) => void;
  setReplaySpeedMs: (ms: number) => void;
}

export const useWorkspaceStore = create<WorkspaceState>((set, get) => ({
  // Market & Chart
  symbol: 'AAPL',
  symbolInfo: null,
  timeframe: '1D',
  chartStyle: 'candles',
  scaleMode: 'regular',
  autoScale: true,
  dateRange: '1Y',
  theme: readInitialTheme(),
  timezone: 'UTC',
  bars: [],
  barsSource: null,
  liveMarketData: true,
  liveDataEnabled: true,
  feedStatus: 'reconnecting',
  feedProvider: null,
  feedReason: null,
  staleSince: null,
  overallFeedStatus: 'reconnecting',
  providerHealth: [],
  liveSymbolsCount: 0,
  staleSymbolsCount: 0,
  unavailableSymbolsCount: 0,
  marketStatusUpdatedAt: null,
  streamStatus: 'disconnected',
  seriesRevision: 0,
  liveTickCount: 0,
  tickFlashBySymbol: {},
  lastDataUpdatedAt: null,
  loadingBars: false,
  marketError: null,
  hoveredBar: null,
  compareSymbols: [],

  // Watchlist & Catalog
  catalogSymbols: [],
  watchlist: [],
  watchlistTickers: readInitialWatchlistTickers(),
  loadingWatchlist: false,

  // Indicators & Drawings
  indicators: [],
  drawings: readInitialDrawings(),
  selectedDrawingId: null,
  drawingSettingsId: null,
  drawingTemplates: readInitialDrawingTemplates(),
  defaultToolStyles: readInitialDefaultToolStyles(),
  activeTool: 'crosshair',
  magnetMode: false,
  keepDrawing: false,
  lockDrawings: false,
  hideDrawings: false,
  undoStack: [],
  redoStack: [],

  // Overlays, AI & BigQuery
  chartOverlay: null,
  overlayVisible: true,
  aiRangeSelection: null,
  connectionStatuses: {
    deepseek: 'disconnected',
    opencode: 'disconnected',
    byok: 'disconnected',
    gemini: 'disconnected',
    bigquery: 'disconnected',
  },
  activeAgentProvider: 'gemini',
  agentProviders: [],
  opencodeModels: [],
  opencodeSelectedModel: null,

  // Shell Chrome & Modals
  activeWorkspaceView: 'chart',
  activeRightTab: 'ai',
  rightPanelWidth: 350,
  bottomDrawerOpen: false,
  bottomDrawerHeight: 320,
  activeBottomTab: 'backtester',
  connectionsModalOpen: false,
  connectionsTab: 'gemini',
  symbolSearchOpen: false,
  compareModalMode: false,
  indicatorsModalOpen: false,
  chartSettingsOpen: false,
  mainMenuOpen: false,
  showGrid: true,
  showBidAskPill: true,

  // Alerts, AI & BigQuery Studio shared state
  workspaceHydrated: false,
  alerts: [],
  alertsError: null,
  aiMessages: [],
  bqSql: '',
  bqResult: null,
  bqDryRun: null,
  bqError: null,
  bqLoading: false,

  // Strategy Backtester, Loaded Strategy & Live Demo Forward Test state
  masterPromptDraft: null,
  backtestReport: null,
  loadedStrategy: null,
  forwardTestActive: false,
  forwardTestStartedAt: null,
  forwardTestAiProvider: 'gemini',
  backtestMarkersVisible: true,
  selectedBacktestTradeNumber: null,
  paperAccount: null,

  // Ultra History Pagination, Pro Overlays, Bar Replay & Chart Interrogation state
  hasMoreHistory: true,
  loadingMoreHistory: false,
  showVolumeProfile: false,
  showSmcOverlay: false,
  showSessionsOverlay: false,
  chartWhyInspectMode: false,
  inspectedBarIndex: null,
  bottomDrawerExpanded: false,
  goToDateTimestamp: null,
  replayActive: false,
  replayIndex: 0,
  replayPlaying: false,
  replaySpeedMs: 500,

  hydrateFromServer: async () => {
    if (useAuthStore.getState().status !== 'authenticated') {
      return;
    }
    if (hydrateServerPromise) {
      return hydrateServerPromise;
    }

    const run = (async () => {
      isHydratingFromServer = true;
      try {
        const res = await apiClient.getWorkspaceBootstrap();
        if (!res.ok) return;

        const patch: Partial<WorkspaceState> = {
          workspaceHydrated: true,
          alertsError: null,
        };

        // 1. Persisted Watchlist
        if (res.watchlist && Array.isArray(res.watchlist.symbols)) {
          const normalizedTickers = Array.from(
            new Set(
              res.watchlist.symbols
                .filter((sym): sym is string => typeof sym === 'string' && sym.trim().length > 0)
                .map((sym) => sym.trim().toUpperCase()),
            ),
          );
          patch.watchlistTickers = normalizedTickers;
          safeSetStorage(STORAGE_WATCHLIST_KEY, JSON.stringify(normalizedTickers));
          const curCatalog = get().catalogSymbols;
          if (curCatalog.length > 0) {
            patch.watchlist = resolveWatchlistFromCatalog(normalizedTickers, curCatalog);
          }
        }

        // 2. Persisted Active Chart Layout (symbol, timeframe, chartStyle, indicators, drawings, appearance)
        if (res.activeLayout) {
          const layout = res.activeLayout;
          if (typeof layout.symbol === 'string' && layout.symbol.trim().length > 0) {
            patch.symbol = layout.symbol.trim().toUpperCase();
          }
          if (
            typeof layout.timeframe === 'string' &&
            VALID_TIMEFRAMES.has(layout.timeframe as Timeframe)
          ) {
            patch.timeframe = layout.timeframe as Timeframe;
          }
          if (
            typeof layout.chartStyle === 'string' &&
            VALID_CHART_STYLES.has(layout.chartStyle as ChartStyle)
          ) {
            patch.chartStyle = layout.chartStyle as ChartStyle;
          }
          if (Array.isArray(layout.indicators)) {
            const validIndicators = layout.indicators.filter(isValidIndicatorConfig);
            patch.indicators = validIndicators;
            // Advance indicatorSeq past hydrated instanceIds so newly added indicators stay unique
            for (const ind of validIndicators) {
              const match = /-(\d+)$/.exec(ind.instanceId);
              if (match) {
                const n = Number(match[1]);
                if (Number.isFinite(n) && n > indicatorSeq) indicatorSeq = n;
              }
            }
          }
          if (Array.isArray(layout.drawings)) {
            const hydratedDrawings = layout.drawings
              .filter(isValidStoredDrawing)
              .slice(-MAX_PERSISTED_DRAWINGS)
              .map((drawing) =>
                isPositionTool(drawing.tool) ? syncPositionDrawing(drawing) : drawing,
              );
            patch.drawings = hydratedDrawings;
            patch.selectedDrawingId = null;
            patch.drawingSettingsId = null;
            patch.undoStack = [];
            patch.redoStack = [];
            if (hydratedDrawings.length === 0) {
              safeRemoveStorage(STORAGE_DRAWINGS_KEY);
            } else {
              safeSetStorage(
                STORAGE_DRAWINGS_KEY,
                JSON.stringify({
                  version: DRAWINGS_SCHEMA_VERSION,
                  savedAt: Date.now(),
                  drawings: hydratedDrawings,
                }),
              );
            }
          }
          if (layout.appearance && typeof layout.appearance === 'object') {
            if (typeof layout.appearance.showGrid === 'boolean') {
              patch.showGrid = layout.appearance.showGrid;
            }
            if (typeof layout.appearance.showBidAskPill === 'boolean') {
              patch.showBidAskPill = layout.appearance.showBidAskPill;
            }
          }
        }

        // 3. Persisted Alerts
        if (Array.isArray(res.alerts)) {
          patch.alerts = res.alerts.map(mapServerAlertToWorkspaceAlert);
        }

        set(patch);
      } catch {
        // Ensure workspace never deadlocks on bootstrap failure
        set({ workspaceHydrated: true });
      } finally {
        isHydratingFromServer = false;
        hydrateServerPromise = null;
      }
    })();

    hydrateServerPromise = run;
    return run;
  },

  resetForLogout: () => {
    if (drawingsPersistTimer !== null) {
      clearTimeout(drawingsPersistTimer);
      drawingsPersistTimer = null;
    }
    if (layoutSyncTimer !== null) {
      clearTimeout(layoutSyncTimer);
      layoutSyncTimer = null;
    }
    if (watchlistSyncTimer !== null) {
      clearTimeout(watchlistSyncTimer);
      watchlistSyncTimer = null;
    }
    if (activeBarsAbort) {
      activeBarsAbort.abort();
      activeBarsAbort = null;
    }
    barsRequestSeq += 1;
    hydrateServerPromise = null;
    isHydratingFromServer = false;

    // Clear user-scoped browser storage so subsequent users never see cached data
    safeRemoveStorage(STORAGE_WATCHLIST_KEY);
    safeRemoveStorage(STORAGE_DRAWINGS_KEY);

    set({
      symbol: 'AAPL',
      symbolInfo: null,
      timeframe: '1D',
      chartStyle: 'candles',
      scaleMode: 'regular',
      autoScale: true,
      dateRange: '1Y',
      bars: [],
      barsSource: null,
      feedStatus: 'unavailable',
      feedProvider: null,
      feedReason: null,
      staleSince: null,
      overallFeedStatus: 'unavailable',
      providerHealth: [],
      liveSymbolsCount: 0,
      staleSymbolsCount: 0,
      unavailableSymbolsCount: 0,
      marketStatusUpdatedAt: null,
      streamStatus: 'disconnected',
      seriesRevision: 0,
      liveTickCount: 0,
      tickFlashBySymbol: {},
      lastDataUpdatedAt: null,
      loadingBars: false,
      marketError: null,
      hoveredBar: null,
      compareSymbols: [],

      catalogSymbols: [],
      watchlist: [],
      watchlistTickers: [...DEFAULT_WATCHLIST_TICKERS],
      loadingWatchlist: false,

      indicators: [],
      drawings: [],
      selectedDrawingId: null,
      drawingSettingsId: null,
      activeTool: 'crosshair',
      undoStack: [],
      redoStack: [],

      chartOverlay: null,
      overlayVisible: true,
      aiRangeSelection: null,
      connectionStatuses: {
        deepseek: 'disconnected',
        opencode: 'disconnected',
        byok: 'disconnected',
        gemini: 'disconnected',
        bigquery: 'disconnected',
      },
      activeAgentProvider: 'gemini',
      agentProviders: [],
      opencodeModels: [],
      opencodeSelectedModel: null,

      activeWorkspaceView: 'chart',
      bottomDrawerOpen: false,
      connectionsModalOpen: false,
      symbolSearchOpen: false,
      compareModalMode: false,
      indicatorsModalOpen: false,
      chartSettingsOpen: false,
      mainMenuOpen: false,

      workspaceHydrated: false,
      alerts: [],
      alertsError: null,
      aiMessages: [],
      bqSql: '',
      bqResult: null,
      bqDryRun: null,
      bqError: null,
      bqLoading: false,

      masterPromptDraft: null,
      backtestReport: null,
      loadedStrategy: null,
      forwardTestActive: false,
      forwardTestStartedAt: null,
      backtestMarkersVisible: true,
      selectedBacktestTradeNumber: null,
      paperAccount: null,

      hasMoreHistory: true,
      loadingMoreHistory: false,
      replayActive: false,
      replayIndex: 0,
      replayPlaying: false,
    });
  },

  initializeWorkspace: async () => {
    applyThemeToDom(get().theme);
    if (useAuthStore.getState().status !== 'authenticated') {
      return;
    }
    if (!get().workspaceHydrated) {
      await get().hydrateFromServer();
    }
    await Promise.all([
      get().loadWatchlist(),
      get().loadChartData(),
      get().refreshMarketStatus(),
      get().refreshConnectionsStatus(),
      get().refreshPaperAccount(),
    ]);
  },

  setSymbol: async (rawSymbol: string) => {
    const normalized = rawSymbol.trim().toUpperCase();
    if (!normalized) return;
    set({ symbol: normalized, marketError: null, hoveredBar: null });
    await get().loadChartData(normalized, get().timeframe);
  },

  setTimeframe: async (timeframe: Timeframe) => {
    set({ timeframe, marketError: null, hoveredBar: null });
    await get().loadChartData(get().symbol, timeframe);
  },

  loadChartData: async (symbolArg?: string, timeframeArg?: Timeframe) => {
    const targetSymbol = (symbolArg ?? get().symbol).trim().toUpperCase();
    const targetTimeframe = timeframeArg ?? get().timeframe;
    const seq = ++barsRequestSeq;

    if (activeBarsAbort) {
      activeBarsAbort.abort();
    }
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    activeBarsAbort = controller;

    set({ loadingBars: true, marketError: null });
    const live = get().liveMarketData;

    try {
      const [ohlcvRes, detailsRes] = await Promise.all([
        apiClient.getOHLCV(
          { symbol: targetSymbol, timeframe: targetTimeframe, limit: 3000, live },
          controller?.signal,
        ),
        apiClient
          .getSymbolDetails(targetSymbol, controller?.signal, live)
          .catch(() => null),
      ]);

      if (seq !== barsRequestSeq) {
        return;
      }

      const resolvedFeedStatus: FeedStatus =
        ohlcvRes.feedStatus ??
        detailsRes?.feedStatus ??
        detailsRes?.details?.feedStatus ??
        (ohlcvRes.bars.length > 0 ? 'live' : 'unavailable');
      const resolvedFeedProvider =
        ohlcvRes.feedProvider ??
        detailsRes?.feedProvider ??
        detailsRes?.details?.feedProvider ??
        null;
      const resolvedFeedReason =
        resolvedFeedStatus === 'live'
          ? null
          : (ohlcvRes.feedReason ??
            detailsRes?.feedReason ??
            detailsRes?.details?.feedReason ??
            (resolvedFeedStatus === 'unavailable'
              ? `No live market feed configured for ${ohlcvRes.symbol}.`
              : null));
      const resolvedStaleSince =
        resolvedFeedStatus === 'live'
          ? null
          : (ohlcvRes.staleSince ??
            detailsRes?.staleSince ??
            detailsRes?.details?.staleSince ??
            null);
      const resolvedBarsSource: WorkspaceState['barsSource'] =
        resolvedFeedStatus === 'live'
          ? 'live'
          : resolvedFeedStatus === 'delayed'
            ? 'delayed'
            : resolvedFeedStatus === 'unavailable'
              ? 'unavailable'
              : ohlcvRes.source === 'seeded'
                ? 'seeded'
                : null;

      set((s) => ({
        symbol: ohlcvRes.symbol,
        timeframe: ohlcvRes.timeframe,
        bars: ohlcvRes.bars,
        barsSource: resolvedBarsSource,
        feedStatus: resolvedFeedStatus,
        feedProvider: resolvedFeedProvider,
        feedReason: resolvedFeedReason,
        staleSince: resolvedStaleSince,
        hasMoreHistory:
          ohlcvRes.hasMoreBefore ??
          (ohlcvRes.bars.length > 0 && ohlcvRes.bars.length < MAX_ULTRA_CHART_BARS),
        loadingMoreHistory: false,
        seriesRevision: s.seriesRevision + 1,
        lastDataUpdatedAt: new Date().toISOString(),
        hoveredBar: ohlcvRes.bars.length === 0 ? null : s.hoveredBar,
        symbolInfo: detailsRes
          ? detailsRes.details
          : (s.catalogSymbols.find((c) => c.symbol === ohlcvRes.symbol) ?? null),
        loadingBars: false,
        marketError: null,
      }));
    } catch (err) {
      if (seq !== barsRequestSeq) {
        return;
      }
      if (err instanceof Error && err.name === 'AbortError') {
        return;
      }
      const message =
        err instanceof Error ? err.message : 'Failed to load market data.';
      set({
        loadingBars: false,
        marketError: message,
      });
    }
  },

  loadMoreHistory: async (chunkSize = 4000) => {
    const state = get();
    if (
      state.loadingMoreHistory ||
      state.loadingBars ||
      !state.hasMoreHistory ||
      state.bars.length === 0 ||
      state.bars.length >= MAX_ULTRA_CHART_BARS
    ) {
      return 0;
    }
    const targetSymbol = state.symbol;
    const targetTimeframe = state.timeframe;
    const earliestTime = state.bars[0].time;
    set({ loadingMoreHistory: true });

    try {
      const remaining = MAX_ULTRA_CHART_BARS - state.bars.length;
      const res = await apiClient.getUltraHistory({
        symbol: targetSymbol,
        timeframe: targetTimeframe,
        limit: Math.min(chunkSize, remaining),
        before: earliestTime,
        live: state.liveMarketData,
      });
      const cur = get();
      if (cur.symbol !== targetSymbol || cur.timeframe !== targetTimeframe) {
        set({ loadingMoreHistory: false });
        return 0;
      }
      if (res.bars.length === 0) {
        set({ loadingMoreHistory: false, hasMoreHistory: false });
        return 0;
      }
      const prevLen = cur.bars.length;
      const merged = mergeBarsChronological(cur.bars, res.bars);
      const added = Math.max(0, merged.length - prevLen);
      set({
        bars: merged,
        loadingMoreHistory: false,
        hasMoreHistory: added > 0 && merged.length < MAX_ULTRA_CHART_BARS,
        seriesRevision: cur.seriesRevision + 1,
      });
      return added;
    } catch {
      set({ loadingMoreHistory: false });
      return 0;
    }
  },

  loadDeepHistory: async (targetBars: number) => {
    const state = get();
    if (state.loadingBars || state.loadingMoreHistory) return;
    const wanted = Math.min(MAX_ULTRA_CHART_BARS, Math.max(1000, Math.floor(targetBars)));
    if (state.bars.length >= wanted) return;
    const targetSymbol = state.symbol;
    const targetTimeframe = state.timeframe;
    set({ loadingMoreHistory: true });
    try {
      const res = await apiClient.getUltraHistory({
        symbol: targetSymbol,
        timeframe: targetTimeframe,
        limit: wanted,
        live: state.liveMarketData,
      });
      const cur = get();
      if (cur.symbol !== targetSymbol || cur.timeframe !== targetTimeframe) {
        set({ loadingMoreHistory: false });
        return;
      }
      const merged = mergeBarsChronological(cur.bars, res.bars);
      set({
        bars: merged,
        loadingMoreHistory: false,
        hasMoreHistory: merged.length < MAX_ULTRA_CHART_BARS,
        seriesRevision: cur.seriesRevision + 1,
      });
    } catch {
      set({ loadingMoreHistory: false });
    }
  },

  setLiveMarketData: async (live: boolean) => {
    set({
      liveMarketData: live,
      liveDataEnabled: live,
      ...(live ? {} : { streamStatus: 'disconnected' as const }),
    });
    await Promise.all([
      get().loadWatchlist(),
      get().loadChartData(),
      get().refreshMarketStatus(),
    ]);
  },

  setStreamStatus: (streamStatus) => set({ streamStatus }),

  applyMarketFeedStatus: (payload) => {
    set((s) => {
      const nextPatch: Partial<WorkspaceState> = {};

      let nextProviders: ProviderFeedHealth[] | null = null;
      if (payload.providerHealth && payload.providerHealth.length > 0) {
        nextProviders = payload.providerHealth;
      } else if (payload.singleProviderHealth) {
        const single = payload.singleProviderHealth;
        const idx = s.providerHealth.findIndex((p) => p.provider === single.provider);
        nextProviders =
          idx >= 0
            ? s.providerHealth.map((p, i) => (i === idx ? single : p))
            : [...s.providerHealth, single];
      }

      if (nextProviders) {
        nextPatch.providerHealth = nextProviders;
        const hasLive = nextProviders.some((p) => p.status === 'live');
        const hasDelayed = nextProviders.some((p) => p.status === 'delayed');
        const hasReconnecting = nextProviders.some((p) => p.status === 'reconnecting');
        nextPatch.overallFeedStatus = hasLive
          ? 'live'
          : hasDelayed
            ? 'delayed'
            : hasReconnecting
              ? 'reconnecting'
              : 'unavailable';
        nextPatch.marketStatusUpdatedAt = payload.updatedAt;
      }

      const payloadSym = payload.symbol?.trim().toUpperCase();
      const activeSym = s.symbol.trim().toUpperCase();
      const appliesToActiveChart =
        payloadSym === activeSym ||
        (!payloadSym &&
          (!payload.provider || !s.feedProvider || payload.provider === s.feedProvider) &&
          !(payload.feedStatus === 'live' && s.feedStatus === 'unavailable' && s.bars.length === 0));

      if (appliesToActiveChart) {
        nextPatch.feedStatus = payload.feedStatus;
        if (payload.provider !== undefined) {
          nextPatch.feedProvider = payload.provider;
        }
        nextPatch.feedReason =
          payload.feedStatus === 'live' ? null : (payload.reason ?? s.feedReason);
        nextPatch.staleSince =
          payload.feedStatus === 'live' ? null : (payload.staleSince ?? s.staleSince);
        if (payload.feedStatus === 'live') {
          nextPatch.barsSource = 'live';
        } else if (payload.feedStatus === 'delayed') {
          nextPatch.barsSource = 'delayed';
        } else if (payload.feedStatus === 'unavailable' && s.bars.length === 0) {
          nextPatch.barsSource = 'unavailable';
        }
      }

      if (payloadSym) {
        const patchSym = (item: SymbolInfo): SymbolInfo =>
          item.symbol.toUpperCase() === payloadSym
            ? {
                ...item,
                feedStatus: payload.feedStatus,
                feedProvider: payload.provider ?? item.feedProvider,
                feedReason:
                  payload.feedStatus === 'live' ? undefined : (payload.reason ?? item.feedReason),
                staleSince:
                  payload.feedStatus === 'live' ? null : (payload.staleSince ?? item.staleSince),
                ...(payload.feedStatus === 'unavailable' && item.hasLivePrice !== true
                  ? { hasLivePrice: false }
                  : {}),
              }
            : item;

        if (s.symbolInfo && s.symbolInfo.symbol.toUpperCase() === payloadSym) {
          nextPatch.symbolInfo = patchSym(s.symbolInfo);
        }
        if (s.watchlist.some((w) => w.symbol.toUpperCase() === payloadSym)) {
          nextPatch.watchlist = s.watchlist.map(patchSym);
        }
        if (s.catalogSymbols.some((c) => c.symbol.toUpperCase() === payloadSym)) {
          nextPatch.catalogSymbols = s.catalogSymbols.map(patchSym);
        }
      }

      return nextPatch;
    });
  },

  refreshMarketStatus: async () => {
    if (useAuthStore.getState().status !== 'authenticated') {
      return;
    }
    try {
      const res: MarketStatusResponse = await apiClient.getMarketStatus();
      if (!res.ok) return;
      set({
        overallFeedStatus: res.overallStatus,
        providerHealth: res.providers,
        liveSymbolsCount: res.liveSymbolsCount,
        staleSymbolsCount: res.staleSymbolsCount,
        unavailableSymbolsCount: res.unavailableSymbolsCount,
        marketStatusUpdatedAt: res.updatedAt,
      });
    } catch {
      // Non-fatal background market health refresh error
    }
  },

  applyLiveBarTick: (event) => {
    const state = get();
    if (!state.liveMarketData) return;
    if (
      event.symbol.toUpperCase() !== state.symbol.toUpperCase() ||
      event.timeframe !== state.timeframe
    ) {
      return;
    }

    const incoming = event.bar;
    let nextBars: OHLCVBar[];
    if (state.bars.length === 0) {
      nextBars = [incoming];
    } else {
      const last = state.bars[state.bars.length - 1];
      if (incoming.time < last.time) {
        return;
      }
      if (incoming.time === last.time) {
        const merged: OHLCVBar = event.isClosed
          ? incoming
          : {
              time: last.time,
              open: last.open,
              high: Math.max(last.high, incoming.high, incoming.close),
              low: Math.min(last.low, incoming.low, incoming.close),
              close: incoming.close,
              volume: Math.max(last.volume, incoming.volume),
            };
        nextBars = [...state.bars.slice(0, -1), merged];
      } else {
        const appended = [...state.bars, incoming];
        nextBars =
          appended.length > MAX_ULTRA_CHART_BARS
            ? appended.slice(-MAX_ULTRA_CHART_BARS)
            : appended;
      }
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const symUpper = event.symbol.toUpperCase();
    const prevLast = state.symbolInfo?.last ?? state.bars[state.bars.length - 1]?.close;
    const flashDir =
      prevLast !== undefined && incoming.close !== prevLast
        ? incoming.close > prevLast
          ? ('up' as const)
          : ('down' as const)
        : undefined;

    const nextFeedStatus: FeedStatus = event.feedStatus ?? 'live';

    const patchItem = (item: SymbolInfo): SymbolInfo =>
      item.symbol.toUpperCase() === symUpper
        ? {
            ...item,
            last: incoming.close,
            dayHigh:
              item.dayHigh !== undefined ? Math.max(item.dayHigh, incoming.high) : incoming.high,
            dayLow:
              item.dayLow !== undefined ? Math.min(item.dayLow, incoming.low) : incoming.low,
            dataSource: nextFeedStatus === 'delayed' ? 'delayed' : 'live',
            feedStatus: nextFeedStatus,
            feedProvider: event.feedProvider ?? item.feedProvider,
            feedReason: nextFeedStatus === 'live' ? undefined : item.feedReason,
            staleSince: nextFeedStatus === 'live' ? null : (event.staleSince ?? item.staleSince),
            hasLivePrice: event.hasLivePrice ?? true,
            updatedAt: nowIso,
          }
        : item;

    const nextAlerts = evaluateAlertsForPrice(state.alerts, symUpper, incoming.close);

    set({
      bars: nextBars,
      barsSource: nextFeedStatus === 'delayed' ? 'delayed' : 'live',
      feedStatus: nextFeedStatus,
      feedProvider: event.feedProvider ?? state.feedProvider,
      feedReason: nextFeedStatus === 'live' ? null : state.feedReason,
      staleSince: nextFeedStatus === 'live' ? null : (event.staleSince ?? state.staleSince),
      lastDataUpdatedAt: nowIso,
      liveTickCount: state.liveTickCount + 1,
      symbolInfo: state.symbolInfo ? patchItem(state.symbolInfo) : state.symbolInfo,
      catalogSymbols: state.catalogSymbols.map(patchItem),
      watchlist: state.watchlist.map(patchItem),
      ...(nextAlerts !== state.alerts ? { alerts: nextAlerts } : {}),
      ...(flashDir
        ? {
            tickFlashBySymbol: {
              ...state.tickFlashBySymbol,
              [symUpper]: { dir: flashDir, at: nowMs },
            },
          }
        : {}),
    });
  },

  applyLiveQuoteTick: (tick) => {
    const state = get();
    if (!state.liveMarketData) return;

    const isBookOnly = tick.source === 'book';
    const hasLast =
      !isBookOnly &&
      tick.hasLivePrice !== false &&
      tick.feedStatus !== 'unavailable' &&
      typeof tick.last === 'number' &&
      Number.isFinite(tick.last) &&
      tick.last > 0;

    if (
      !hasLast &&
      tick.bid === undefined &&
      tick.ask === undefined &&
      tick.feedStatus === undefined
    ) {
      return;
    }

    const symUpper = tick.symbol.toUpperCase();
    const nowMs = Date.now();
    const existingItem =
      state.catalogSymbols.find((s) => s.symbol.toUpperCase() === symUpper) ??
      state.watchlist.find((s) => s.symbol.toUpperCase() === symUpper) ??
      (state.symbolInfo?.symbol.toUpperCase() === symUpper ? state.symbolInfo : undefined);

    const prevLast = existingItem?.last;
    const tradePrice = hasLast ? (tick.last as number) : undefined;
    const flashDir =
      tradePrice !== undefined && prevLast !== undefined && prevLast > 0 && tradePrice !== prevLast
        ? tradePrice > prevLast
          ? ('up' as const)
          : ('down' as const)
        : undefined;

    const resolvedTickFeedStatus: FeedStatus =
      tick.feedStatus ?? (tradePrice !== undefined ? 'live' : existingItem?.feedStatus ?? 'live');

    const mergeQuote = (item: SymbolInfo): SymbolInfo =>
      item.symbol.toUpperCase() === symUpper
        ? {
            ...item,
            last: tradePrice ?? item.last,
            change: tick.change ?? item.change,
            changePercent: tick.changePercent ?? item.changePercent,
            bid: tick.bid ?? item.bid,
            ask: tick.ask ?? item.ask,
            volume: tick.volume ?? item.volume,
            dayHigh: tick.dayHigh ?? item.dayHigh,
            dayLow: tick.dayLow ?? item.dayLow,
            marketOpen: tick.marketOpen ?? item.marketOpen,
            dataSource:
              resolvedTickFeedStatus === 'live'
                ? 'live'
                : resolvedTickFeedStatus === 'delayed'
                  ? 'delayed'
                  : resolvedTickFeedStatus === 'unavailable'
                    ? 'unavailable'
                    : item.dataSource,
            feedStatus: resolvedTickFeedStatus,
            feedProvider: tick.feedProvider ?? item.feedProvider,
            feedReason:
              resolvedTickFeedStatus === 'live'
                ? undefined
                : (tick.feedReason ?? item.feedReason),
            staleSince:
              resolvedTickFeedStatus === 'live'
                ? null
                : (tick.staleSince ?? item.staleSince),
            hasLivePrice:
              tick.hasLivePrice ??
              (resolvedTickFeedStatus === 'unavailable'
                ? false
                : tradePrice !== undefined
                  ? true
                  : item.hasLivePrice),
            updatedAt: tick.updatedAt,
          }
        : item;

    let nextBars = state.bars;
    const nextSeriesRevision = state.seriesRevision;
    if (tradePrice !== undefined && symUpper === state.symbol.toUpperCase() && state.bars.length > 0) {
      const lastBar = state.bars[state.bars.length - 1];
      const stepSec = TIMEFRAME_SECONDS_MAP[state.timeframe];
      const parsedTickMs = tick.updatedAt ? Date.parse(tick.updatedAt) : NaN;
      const refSec = Number.isFinite(parsedTickMs)
        ? Math.floor(parsedTickMs / 1000)
        : Math.floor(nowMs / 1000);
      const ageSec = refSec - lastBar.time;
      const maxWindowSec = Math.max(stepSec * 2, 1800);
      const isSessionOpen = tick.marketOpen !== false && state.symbolInfo?.marketOpen !== false;
      if (isSessionOpen && ageSec >= -60 && ageSec < maxWindowSec) {
        const updatedBar: OHLCVBar = {
          ...lastBar,
          close: tradePrice,
          high: Math.max(lastBar.high, tradePrice),
          low: Math.min(lastBar.low, tradePrice),
        };
        nextBars = [...state.bars.slice(0, -1), updatedBar];
      }
    }

    const nextAlerts =
      tradePrice !== undefined
        ? evaluateAlertsForPrice(state.alerts, symUpper, tradePrice)
        : state.alerts;

    const isActiveSymbol = symUpper === state.symbol.toUpperCase();

    set({
      bars: nextBars,
      seriesRevision: nextSeriesRevision,
      lastDataUpdatedAt: tick.updatedAt,
      liveTickCount: state.liveTickCount + 1,
      ...(isActiveSymbol && (tradePrice !== undefined || tick.feedStatus !== undefined)
        ? {
            feedStatus: resolvedTickFeedStatus,
            feedProvider: tick.feedProvider ?? state.feedProvider,
            feedReason:
              resolvedTickFeedStatus === 'live'
                ? null
                : (tick.feedReason ?? state.feedReason),
            staleSince:
              resolvedTickFeedStatus === 'live'
                ? null
                : (tick.staleSince ?? state.staleSince),
          }
        : {}),
      symbolInfo:
        state.symbolInfo && state.symbolInfo.symbol.toUpperCase() === symUpper
          ? mergeQuote(state.symbolInfo)
          : state.symbolInfo,
      catalogSymbols: state.catalogSymbols.map(mergeQuote),
      watchlist: state.watchlist.map(mergeQuote),
      ...(nextAlerts !== state.alerts ? { alerts: nextAlerts } : {}),
      ...(flashDir
        ? {
            tickFlashBySymbol: {
              ...state.tickFlashBySymbol,
              [symUpper]: { dir: flashDir, at: nowMs },
            },
          }
        : {}),
    });
  },

  refreshLivePrices: async () => {
    const state = get();
    if (!state.liveMarketData || state.loadingBars) return;
    const targetSymbol = state.symbol;
    const targetTimeframe = state.timeframe;

    try {
      const [ohlcvRes, detailsRes, symbolsRes] = await Promise.all([
        apiClient.getOHLCV({
          symbol: targetSymbol,
          timeframe: targetTimeframe,
          limit: 300,
          live: true,
          refresh: true,
        }),
        apiClient.getSymbolDetails(targetSymbol, undefined, true, true).catch(() => null),
        apiClient.getSymbols({ live: true, refresh: true }).catch(() => null),
      ]);

      const cur = get();
      if (cur.symbol !== targetSymbol || cur.timeframe !== targetTimeframe || !cur.liveMarketData) {
        return;
      }

      const resolvedFeedStatus: FeedStatus =
        ohlcvRes.feedStatus ??
        detailsRes?.feedStatus ??
        detailsRes?.details?.feedStatus ??
        (ohlcvRes.bars.length > 0 ? 'live' : 'unavailable');
      const resolvedBarsSource: WorkspaceState['barsSource'] =
        resolvedFeedStatus === 'live'
          ? 'live'
          : resolvedFeedStatus === 'delayed'
            ? 'delayed'
            : resolvedFeedStatus === 'unavailable'
              ? 'unavailable'
              : ohlcvRes.source === 'seeded'
                ? 'seeded'
                : null;

      const patch: Partial<WorkspaceState> = {
        bars:
          ohlcvRes.bars.length > 0
            ? mergeBarsChronological(cur.bars, ohlcvRes.bars)
            : cur.bars,
        barsSource: resolvedBarsSource,
        feedStatus: resolvedFeedStatus,
        feedProvider:
          ohlcvRes.feedProvider ??
          detailsRes?.feedProvider ??
          detailsRes?.details?.feedProvider ??
          cur.feedProvider,
        feedReason:
          resolvedFeedStatus === 'live'
            ? null
            : (ohlcvRes.feedReason ??
              detailsRes?.feedReason ??
              detailsRes?.details?.feedReason ??
              cur.feedReason),
        staleSince:
          resolvedFeedStatus === 'live'
            ? null
            : (ohlcvRes.staleSince ??
              detailsRes?.staleSince ??
              detailsRes?.details?.staleSince ??
              cur.staleSince),
        lastDataUpdatedAt: new Date().toISOString(),
        ...(cur.bars.length === 0 && ohlcvRes.bars.length > 0
          ? { seriesRevision: cur.seriesRevision + 1 }
          : {}),
      };
      if (detailsRes) {
        patch.symbolInfo = detailsRes.details;
      }
      if (symbolsRes) {
        const mergedMap = new Map<string, SymbolInfo>();
        for (const item of cur.catalogSymbols) mergedMap.set(item.symbol, item);
        for (const item of symbolsRes.symbols) mergedMap.set(item.symbol, item);
        if (detailsRes) mergedMap.set(detailsRes.details.symbol, detailsRes.details);
        const nextCatalog = Array.from(mergedMap.values());
        patch.catalogSymbols = nextCatalog;
        patch.watchlist = resolveWatchlistFromCatalog(cur.watchlistTickers, nextCatalog);
      }
      set(patch);
      void get().refreshMarketStatus();
    } catch {
      // Keep existing chart & watchlist data intact on transient refresh errors
    }
  },

  setChartStyle: (chartStyle) => set({ chartStyle }),
  setScaleMode: (scaleMode) => set({ scaleMode }),
  setAutoScale: (autoScale) => set({ autoScale }),
  toggleAutoScale: () => set((s) => ({ autoScale: !s.autoScale })),
  setDateRange: (dateRange) => set({ dateRange }),

  setTheme: (theme) => {
    safeSetStorage(STORAGE_THEME_KEY, theme);
    applyThemeToDom(theme);
    set({ theme });
  },

  toggleTheme: () => {
    const next: ThemeMode = get().theme === 'dark' ? 'light' : 'dark';
    get().setTheme(next);
  },

  setTimezone: (timezone) => set({ timezone }),
  setHoveredBar: (hoveredBar) => set({ hoveredBar }),

  addCompareSymbol: (rawSymbol) => {
    const normalized = rawSymbol.trim().toUpperCase();
    if (!normalized || normalized === get().symbol) return;
    set((s) => ({
      compareSymbols: s.compareSymbols.includes(normalized)
        ? s.compareSymbols
        : [...s.compareSymbols, normalized],
    }));
  },

  removeCompareSymbol: (rawSymbol) => {
    const normalized = rawSymbol.trim().toUpperCase();
    set((s) => ({
      compareSymbols: s.compareSymbols.filter((sym) => sym !== normalized),
    }));
  },

  loadWatchlist: async () => {
    set({ loadingWatchlist: true });
    try {
      const live = get().liveMarketData;
      const { symbols } = await apiClient.getSymbols({ live });
      const tickers = get().watchlistTickers;
      const existingSet = new Set(symbols.map((s) => s.symbol.toUpperCase()));
      const defaultSet = new Set(DEFAULT_WATCHLIST_TICKERS);
      const customMissing = tickers.filter(
        (t) => !existingSet.has(t.toUpperCase()) && !defaultSet.has(t.toUpperCase()),
      );
      let mergedCatalog = symbols;
      if (customMissing.length > 0) {
        const extra = await Promise.allSettled(
          customMissing.map((t) => apiClient.getSymbolDetails(t, undefined, live)),
        );
        const additions: SymbolInfo[] = [];
        for (const item of extra) {
          if (item.status === 'fulfilled') {
            const sym = item.value.details.symbol.toUpperCase();
            if (!existingSet.has(sym)) {
              existingSet.add(sym);
              additions.push(item.value.details);
            }
          }
        }
        if (additions.length > 0) {
          mergedCatalog = [...symbols, ...additions];
        }
      }
      const watchlist = resolveWatchlistFromCatalog(tickers, mergedCatalog);
      set({
        catalogSymbols: mergedCatalog,
        watchlist,
        loadingWatchlist: false,
      });
    } catch {
      set({ loadingWatchlist: false });
    }
  },

  addToWatchlist: async (rawSymbol) => {
    const normalized = rawSymbol.trim().toUpperCase();
    if (!normalized) return;

    let resolvedInfo = get().catalogSymbols.find(
      (item) => item.symbol.toUpperCase() === normalized,
    );

    if (!resolvedInfo) {
      try {
        const res = await apiClient.getSymbolDetails(
          normalized,
          undefined,
          get().liveMarketData,
        );
        resolvedInfo = res.details;
      } catch {
        return;
      }
    }

    const canonical = resolvedInfo.symbol.toUpperCase();
    const infoToStore = resolvedInfo;

    set((s) => {
      const nextTickers = s.watchlistTickers.includes(canonical)
        ? s.watchlistTickers
        : [...s.watchlistTickers, canonical];

      safeSetStorage(STORAGE_WATCHLIST_KEY, JSON.stringify(nextTickers));

      const nextCatalog = s.catalogSymbols.some(
        (c) => c.symbol.toUpperCase() === canonical,
      )
        ? s.catalogSymbols
        : [...s.catalogSymbols, infoToStore];

      return {
        catalogSymbols: nextCatalog,
        watchlistTickers: nextTickers,
        watchlist: resolveWatchlistFromCatalog(nextTickers, nextCatalog),
      };
    });
  },

  removeFromWatchlist: (rawSymbol) => {
    const normalized = rawSymbol.trim().toUpperCase();
    const nextTickers = get().watchlistTickers.filter(
      (t) => t.toUpperCase() !== normalized,
    );
    safeSetStorage(STORAGE_WATCHLIST_KEY, JSON.stringify(nextTickers));
    set((s) => ({
      watchlistTickers: nextTickers,
      watchlist: resolveWatchlistFromCatalog(nextTickers, s.catalogSymbols),
    }));
  },

  addIndicator: (ind) => {
    const instanceId = ind.instanceId || `${ind.id}-${++indicatorSeq}`;
    const newInd: IndicatorConfig = {
      ...ind,
      instanceId,
    };
    set((s) => ({
      indicators: [...s.indicators, newInd],
    }));
  },

  toggleIndicatorVisibility: (instanceId) => {
    set((s) => ({
      indicators: s.indicators.map((ind) =>
        ind.instanceId === instanceId ? { ...ind, visible: !ind.visible } : ind,
      ),
    }));
  },

  updateIndicatorParams: (instanceId, params) => {
    set((s) => ({
      indicators: s.indicators.map((ind) =>
        ind.instanceId === instanceId
          ? { ...ind, params: { ...ind.params, ...params } }
          : ind,
      ),
    }));
  },

  removeIndicator: (instanceId) => {
    set((s) => ({
      indicators: s.indicators.filter((ind) => ind.instanceId !== instanceId),
    }));
  },

  setActiveTool: (activeTool) =>
    set((s) => ({
      activeTool,
      selectedDrawingId: activeTool === 'crosshair' ? s.selectedDrawingId : null,
    })),

  addDrawing: (drawing) => {
    set((s) => {
      const defaults = s.defaultToolStyles[drawing.tool] ?? {};
      const merged: DrawingObject = {
        ...defaults,
        ...drawing,
        color: defaults.color ?? drawing.color,
        lineWidth: defaults.lineWidth ?? drawing.lineWidth,
        lineStyle: defaults.lineStyle ?? drawing.lineStyle,
        lineOpacity: defaults.lineOpacity ?? drawing.lineOpacity,
        borderColor: defaults.borderColor ?? drawing.borderColor,
        borderWidth: defaults.borderWidth ?? drawing.borderWidth,
        borderStyle: defaults.borderStyle ?? drawing.borderStyle,
        borderOpacity: defaults.borderOpacity ?? drawing.borderOpacity,
        showBorder: defaults.showBorder ?? drawing.showBorder,
        fillColor: defaults.fillColor ?? drawing.fillColor,
        fillOpacity: defaults.fillOpacity ?? drawing.fillOpacity,
        showFill: defaults.showFill ?? drawing.showFill,
        extendLeft: defaults.extendLeft ?? drawing.extendLeft,
        extendRight: defaults.extendRight ?? drawing.extendRight,
        showMidline: defaults.showMidline ?? drawing.showMidline,
        showPriceLabels: defaults.showPriceLabels ?? drawing.showPriceLabels,
        showStats: defaults.showStats ?? drawing.showStats,
        arrowStart: defaults.arrowStart ?? drawing.arrowStart,
        arrowEnd: defaults.arrowEnd ?? drawing.arrowEnd,
        fontSize: defaults.fontSize ?? drawing.fontSize,
        textColor: defaults.textColor ?? drawing.textColor,
        textBold: defaults.textBold ?? drawing.textBold,
        textItalic: defaults.textItalic ?? drawing.textItalic,
        textAlign: defaults.textAlign ?? drawing.textAlign,
        fibLevels: defaults.fibLevels ?? drawing.fibLevels,
        reverseFib: defaults.reverseFib ?? drawing.reverseFib,
        pitchforkStyle: defaults.pitchforkStyle ?? drawing.pitchforkStyle,
        riskAmountUsd: defaults.riskAmountUsd ?? drawing.riskAmountUsd,
        visibleTimeframes: defaults.visibleTimeframes ?? drawing.visibleTimeframes,
        accountSize: defaults.accountSize ?? drawing.accountSize,
        lotSize: defaults.lotSize ?? drawing.lotSize,
        riskMode: defaults.riskMode ?? drawing.riskMode,
        riskValue: defaults.riskValue ?? drawing.riskValue,
        leverage: defaults.leverage ?? drawing.leverage,
        pointValue: defaults.pointValue ?? drawing.pointValue,
        qtyPrecision: defaults.qtyPrecision ?? drawing.qtyPrecision,
        stopColor: defaults.stopColor ?? drawing.stopColor,
        targetColor: defaults.targetColor ?? drawing.targetColor,
        compactStats: defaults.compactStats ?? drawing.compactStats,
        alwaysShowStats: defaults.alwaysShowStats ?? drawing.alwaysShowStats,
        tickSize: defaults.tickSize ?? drawing.tickSize,
      };
      const stored = isPositionTool(merged.tool)
        ? syncPositionDrawing(merged)
        : merged;
      return {
        undoStack: pushUndoSnapshot(s.undoStack, s.drawings),
        redoStack: [],
        drawings: [...s.drawings, stored],
        selectedDrawingId: stored.id,
        activeTool: s.keepDrawing ? s.activeTool : 'crosshair',
      };
    });
  },

  updateDrawing: (id, patch, options) => {
    set((s) => ({
      ...(options?.skipUndo
        ? {}
        : {
            undoStack: pushUndoSnapshot(s.undoStack, s.drawings),
            redoStack: [],
          }),
      drawings: s.drawings.map((d) => {
        if (d.id !== id) return d;
        const next = (
          options?.replace
            ? {
                ...patch,
                points: (patch.points ?? d.points).map((p) => ({ ...p })),
              }
            : { ...d, ...patch }
        ) as DrawingObject;
        if (!isPositionTool(next.tool)) return next;

        // Three-anchor contract: points = [entry, target, stop]. Whenever the
        // caller moves points (body drag, handle drag, coordinates tab), the
        // bracket metadata must follow instead of going stale.
        const points = next.points ?? d.points;
        const withPoints =
          patch.points !== undefined
            ? {
                ...next,
                targetPrice: points[1]?.price ?? next.targetPrice,
                stopPrice: points[2]?.price ?? next.stopPrice,
              }
            : next;
        return syncPositionDrawing(withPoints);
      }),
    }));
  },

  selectDrawing: (selectedDrawingId) => set({ selectedDrawingId }),

  openDrawingSettings: (drawingSettingsId) =>
    set((s) => ({
      drawingSettingsId,
      selectedDrawingId: drawingSettingsId ?? s.selectedDrawingId,
    })),

  saveDrawingTemplate: (name, fromDrawing) => {
    const cleanName = name.trim() || `${fromDrawing.tool.toUpperCase()} Preset`;
    const tpl: DrawingStyleTemplate = {
      id: `tpl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      name: cleanName,
      tool: fromDrawing.tool,
      color: fromDrawing.color,
      lineWidth: fromDrawing.lineWidth ?? 2,
      lineStyle: fromDrawing.lineStyle ?? 'solid',
      lineOpacity: fromDrawing.lineOpacity,
      borderColor: fromDrawing.borderColor,
      borderWidth: fromDrawing.borderWidth,
      borderStyle: fromDrawing.borderStyle,
      borderOpacity: fromDrawing.borderOpacity,
      showBorder: fromDrawing.showBorder,
      fillColor: fromDrawing.fillColor ?? fromDrawing.color,
      fillOpacity: fromDrawing.fillOpacity ?? 0.16,
      showFill: fromDrawing.showFill !== false,
      extendLeft: fromDrawing.extendLeft,
      extendRight: fromDrawing.extendRight,
      showMidline: fromDrawing.showMidline,
      showPriceLabels: fromDrawing.showPriceLabels,
      showStats: fromDrawing.showStats,
      arrowStart: fromDrawing.arrowStart,
      arrowEnd: fromDrawing.arrowEnd,
      fontSize: fromDrawing.fontSize,
      textColor: fromDrawing.textColor,
      textBold: fromDrawing.textBold,
      textItalic: fromDrawing.textItalic,
      textAlign: fromDrawing.textAlign,
      fibLevels: fromDrawing.fibLevels ? [...fromDrawing.fibLevels] : undefined,
      reverseFib: fromDrawing.reverseFib,
      pitchforkStyle: fromDrawing.pitchforkStyle,
      riskAmountUsd: fromDrawing.riskAmountUsd,
      visibleTimeframes: fromDrawing.visibleTimeframes
        ? [...fromDrawing.visibleTimeframes]
        : undefined,
      accountSize: fromDrawing.accountSize,
      lotSize: fromDrawing.lotSize,
      riskMode: fromDrawing.riskMode,
      riskValue: fromDrawing.riskValue,
      leverage: fromDrawing.leverage,
      pointValue: fromDrawing.pointValue,
      qtyPrecision: fromDrawing.qtyPrecision,
      stopColor: fromDrawing.stopColor,
      targetColor: fromDrawing.targetColor,
      compactStats: fromDrawing.compactStats,
      alwaysShowStats: fromDrawing.alwaysShowStats,
      tickSize: fromDrawing.tickSize,
    };
    set((s) => {
      const next = [...s.drawingTemplates, tpl];
      safeSetStorage(STORAGE_DRAWING_TEMPLATES_KEY, JSON.stringify(next));
      return { drawingTemplates: next };
    });
  },

  deleteDrawingTemplate: (templateId) => {
    set((s) => {
      const next = s.drawingTemplates.filter((t) => t.id !== templateId);
      safeSetStorage(STORAGE_DRAWING_TEMPLATES_KEY, JSON.stringify(next));
      return { drawingTemplates: next };
    });
  },

  applyDrawingTemplate: (drawingId, templateId) => {
    const tpl = get().drawingTemplates.find((t) => t.id === templateId);
    if (!tpl) return;
    get().updateDrawing(drawingId, {
      color: tpl.color,
      lineWidth: tpl.lineWidth,
      lineStyle: tpl.lineStyle,
      lineOpacity: tpl.lineOpacity,
      borderColor: tpl.borderColor ?? tpl.color,
      borderWidth: tpl.borderWidth ?? tpl.lineWidth,
      borderStyle: tpl.borderStyle ?? tpl.lineStyle,
      borderOpacity: tpl.borderOpacity,
      showBorder: tpl.showBorder ?? true,
      fillColor: tpl.fillColor ?? tpl.color,
      fillOpacity: tpl.fillOpacity,
      showFill: tpl.showFill,
      extendLeft: tpl.extendLeft,
      extendRight: tpl.extendRight,
      showMidline: tpl.showMidline,
      showPriceLabels: tpl.showPriceLabels,
      showStats: tpl.showStats,
      arrowStart: tpl.arrowStart,
      arrowEnd: tpl.arrowEnd,
      fontSize: tpl.fontSize,
      textColor: tpl.textColor,
      textBold: tpl.textBold,
      textItalic: tpl.textItalic,
      textAlign: tpl.textAlign,
      ...(tpl.fibLevels ? { fibLevels: [...tpl.fibLevels] } : {}),
      ...(tpl.reverseFib !== undefined ? { reverseFib: tpl.reverseFib } : {}),
      ...(tpl.pitchforkStyle ? { pitchforkStyle: tpl.pitchforkStyle } : {}),
      ...(tpl.riskAmountUsd ? { riskAmountUsd: tpl.riskAmountUsd } : {}),
      ...(tpl.visibleTimeframes ? { visibleTimeframes: [...tpl.visibleTimeframes] } : {}),
      ...(tpl.accountSize !== undefined ? { accountSize: tpl.accountSize } : {}),
      ...(tpl.lotSize !== undefined ? { lotSize: tpl.lotSize } : {}),
      ...(tpl.riskMode ? { riskMode: tpl.riskMode } : {}),
      ...(tpl.riskValue !== undefined ? { riskValue: tpl.riskValue } : {}),
      ...(tpl.leverage !== undefined ? { leverage: tpl.leverage } : {}),
      ...(tpl.pointValue !== undefined ? { pointValue: tpl.pointValue } : {}),
      ...(tpl.qtyPrecision !== undefined ? { qtyPrecision: tpl.qtyPrecision } : {}),
      ...(tpl.stopColor ? { stopColor: tpl.stopColor } : {}),
      ...(tpl.targetColor ? { targetColor: tpl.targetColor } : {}),
      ...(tpl.compactStats !== undefined ? { compactStats: tpl.compactStats } : {}),
      ...(tpl.alwaysShowStats !== undefined
        ? { alwaysShowStats: tpl.alwaysShowStats }
        : {}),
      ...(tpl.tickSize !== undefined ? { tickSize: tpl.tickSize } : {}),
    });
  },

  setDefaultToolStyle: (tool, patch) => {
    set((s) => {
      const next = {
        ...s.defaultToolStyles,
        [tool]: { ...(s.defaultToolStyles[tool] ?? {}), ...patch },
      };
      safeSetStorage(STORAGE_DRAWING_DEFAULTS_KEY, JSON.stringify(next));
      return { defaultToolStyles: next };
    });
  },

  reorderDrawing: (id, direction) => {
    set((s) => {
      const idx = s.drawings.findIndex((d) => d.id === id);
      if (idx === -1) return s;
      const target = s.drawings[idx];
      const rest = s.drawings.filter((d) => d.id !== id);
      const nextDrawings =
        direction === 'front' ? [...rest, target] : [target, ...rest];
      return {
        undoStack: pushUndoSnapshot(s.undoStack, s.drawings),
        redoStack: [],
        drawings: nextDrawings,
      };
    });
  },

  deleteSelectedDrawing: () => {
    const selectedId = get().selectedDrawingId;
    if (!selectedId) return;
    set((s) => ({
      undoStack: pushUndoSnapshot(s.undoStack, s.drawings),
      redoStack: [],
      drawings: s.drawings.filter((d) => d.id !== selectedId),
      selectedDrawingId: null,
    }));
  },

  removeAllDrawings: () => {
    if (get().drawings.length === 0) return;
    set((s) => ({
      undoStack: pushUndoSnapshot(s.undoStack, s.drawings),
      redoStack: [],
      drawings: [],
      selectedDrawingId: null,
    }));
  },

  toggleMagnetMode: () => set((s) => ({ magnetMode: !s.magnetMode })),
  toggleKeepDrawing: () => set((s) => ({ keepDrawing: !s.keepDrawing })),
  toggleLockDrawings: () => set((s) => ({ lockDrawings: !s.lockDrawings })),
  toggleHideDrawings: () => set((s) => ({ hideDrawings: !s.hideDrawings })),

  undo: () => {
    const { undoStack, drawings, selectedDrawingId } = get();
    if (undoStack.length === 0) return;
    const previous = undoStack[undoStack.length - 1];
    const nextUndo = undoStack.slice(0, -1);
    const nextRedo = pushUndoSnapshot(get().redoStack, drawings);
    const stillSelected =
      selectedDrawingId && previous.some((d) => d.id === selectedDrawingId)
        ? selectedDrawingId
        : null;
    set({
      drawings: previous,
      undoStack: nextUndo,
      redoStack: nextRedo,
      selectedDrawingId: stillSelected,
    });
  },

  redo: () => {
    const { redoStack, drawings, selectedDrawingId } = get();
    if (redoStack.length === 0) return;
    const nextSnapshot = redoStack[redoStack.length - 1];
    const nextRedo = redoStack.slice(0, -1);
    const nextUndo = pushUndoSnapshot(get().undoStack, drawings);
    const stillSelected =
      selectedDrawingId && nextSnapshot.some((d) => d.id === selectedDrawingId)
        ? selectedDrawingId
        : null;
    set({
      drawings: nextSnapshot,
      undoStack: nextUndo,
      redoStack: nextRedo,
      selectedDrawingId: stillSelected,
    });
  },

  setChartOverlay: (chartOverlay) => set({ chartOverlay }),
  setOverlayVisible: (overlayVisible) => set({ overlayVisible }),
  setAIRangeSelection: (aiRangeSelection) => set({ aiRangeSelection }),

  setConnectionStatus: (provider, status) => {
    set((s) => ({
      connectionStatuses: {
        ...s.connectionStatuses,
        [provider]: status,
      },
    }));
  },

  setConnectionStatuses: (patch) => {
    set((s) => ({
      connectionStatuses: {
        ...s.connectionStatuses,
        ...patch,
      },
    }));
  },

  setOpenCodeModels: (opencodeModels) => set({ opencodeModels }),

  setOpenCodeSelectedModel: async (model) => {
    set({ opencodeSelectedModel: model });
    try {
      await apiClient.saveConnections({
        opencode: {
          providerId: model?.providerID ?? '',
          modelId: model?.modelID ?? '',
        },
      });
    } catch {
      // Keep local selection active even if offline/unit test environment
    }
  },

  setActiveWorkspaceView: (activeWorkspaceView) =>
    set((s) => ({
      activeWorkspaceView,
      activeRightTab: activeWorkspaceView === 'heatmap' ? null : s.activeRightTab ?? 'ai',
    })),

  toggleHeatmapView: () =>
    set((s) => {
      const next: WorkspaceView = s.activeWorkspaceView === 'heatmap' ? 'chart' : 'heatmap';
      return {
        activeWorkspaceView: next,
        activeRightTab: next === 'heatmap' ? null : s.activeRightTab ?? 'ai',
      };
    }),

  setActiveRightTab: (activeRightTab) => set({ activeRightTab }),

  toggleRightTab: (tab) => {
    set((s) => ({
      activeRightTab: s.activeRightTab === tab ? null : tab,
    }));
  },

  setRightPanelWidth: (width) => {
    set({ rightPanelWidth: Math.max(240, Math.min(480, width)) });
  },

  setBottomDrawerOpen: (bottomDrawerOpen) => set({ bottomDrawerOpen }),
  toggleBottomDrawer: () => set((s) => ({ bottomDrawerOpen: !s.bottomDrawerOpen })),

  setBottomDrawerHeight: (height) => {
    set({ bottomDrawerHeight: Math.max(140, Math.min(480, height)) });
  },

  setActiveBottomTab: (activeBottomTab) =>
    set({ activeBottomTab, bottomDrawerOpen: true }),

  openConnectionsModal: (tab) => {
    set((s) => ({
      connectionsModalOpen: true,
      connectionsTab: tab ?? s.connectionsTab,
    }));
  },

  closeConnectionsModal: () => set({ connectionsModalOpen: false }),
  setConnectionsModalOpen: (open, tab) => {
    set((s) => ({
      connectionsModalOpen: open,
      ...(tab !== undefined ? { connectionsTab: tab } : {}),
    }));
  },
  setConnectionsTab: (connectionsTab) => set({ connectionsTab }),
  setSymbolSearchOpen: (symbolSearchOpen, compareMode = false) =>
    set({ symbolSearchOpen, compareModalMode: symbolSearchOpen ? compareMode : false }),
  setIndicatorsModalOpen: (indicatorsModalOpen) => set({ indicatorsModalOpen }),
  setChartSettingsOpen: (chartSettingsOpen) => set({ chartSettingsOpen }),
  setMainMenuOpen: (mainMenuOpen) => set({ mainMenuOpen }),
  setShowGrid: (showGrid) => set({ showGrid }),
  setShowBidAskPill: (showBidAskPill) => set({ showBidAskPill }),

  addAlert: (alert) => {
    if (useAuthStore.getState().status === 'authenticated') {
      void get().createPersistedAlert({
        symbol: alert.symbol,
        kind: alert.condition === 'below' ? 'price_below' : 'price_above',
        targetPrice: alert.targetPrice,
        note: alert.note,
      });
      return;
    }
    set((s) => ({
      alerts: [
        {
          ...alert,
          id: `alert-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          kind: alert.condition === 'below' ? 'price_below' : 'price_above',
          active: true,
          createdAt: new Date().toISOString(),
          triggered: false,
        },
        ...s.alerts,
      ],
    }));
  },

  removeAlert: (id) => {
    if (useAuthStore.getState().status === 'authenticated') {
      void get().deletePersistedAlert(id);
      return;
    }
    set((s) => ({ alerts: s.alerts.filter((a) => a.id !== id) }));
  },

  refreshAlerts: async () => {
    if (useAuthStore.getState().status !== 'authenticated') return;
    try {
      const res = await apiClient.getAlerts();
      if (res.ok) {
        set({
          alerts: res.alerts.map(mapServerAlertToWorkspaceAlert),
          alertsError: null,
        });
      }
    } catch (err) {
      set({
        alertsError:
          err instanceof ApiError
            ? err.message
            : err instanceof Error
              ? err.message
              : 'Failed to load alerts.',
      });
    }
  },

  createPersistedAlert: async (input) => {
    const sym = input.symbol.trim().toUpperCase();
    if (!sym) return false;

    const noteClean = input.note?.trim() || undefined;
    const webhookClean = input.webhookUrl?.trim() || undefined;
    const optimisticId = `optimistic-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

    const optimisticAlert: WorkspacePriceAlert = {
      id: optimisticId,
      symbol: sym,
      condition: input.kind === 'price_below' ? 'below' : 'above',
      kind: input.kind,
      targetPrice: input.targetPrice ?? 0,
      volatilityThreshold: input.threshold,
      note: noteClean,
      channels: webhookClean ? ['in_app', { type: 'webhook', url: webhookClean }] : ['in_app'],
      webhookUrl: webhookClean,
      cooldownSeconds: input.cooldownSeconds ?? 60,
      active: true,
      createdAt: new Date().toISOString(),
      triggered: false,
      pending: true,
    };

    set((s) => ({
      alertsError: null,
      alerts: [optimisticAlert, ...s.alerts],
    }));

    const payload: CreateAlertInput = {
      symbol: sym,
      kind: input.kind,
      channels: ['in_app'],
      active: true,
      ...(input.cooldownSeconds !== undefined ? { cooldownSeconds: input.cooldownSeconds } : {}),
      ...(input.targetPrice !== undefined && Number.isFinite(input.targetPrice) && input.targetPrice > 0
        ? { targetPrice: input.targetPrice }
        : {}),
      ...(input.threshold !== undefined && Number.isFinite(input.threshold)
        ? { threshold: input.threshold }
        : {}),
      ...(noteClean ? { note: noteClean } : {}),
      ...(webhookClean ? { webhookUrl: webhookClean } : {}),
      condition: {
        ...(input.targetPrice !== undefined && Number.isFinite(input.targetPrice)
          ? { targetPrice: input.targetPrice, price: input.targetPrice }
          : {}),
        ...(input.threshold !== undefined && Number.isFinite(input.threshold)
          ? { threshold: input.threshold, zScore: input.threshold }
          : {}),
        ...(noteClean ? { note: noteClean } : {}),
      },
    };

    try {
      const res = await apiClient.createAlert(payload);
      const saved = mapServerAlertToWorkspaceAlert(res.alert);
      set((s) => ({
        alerts: s.alerts.map((a) => (a.id === optimisticId ? saved : a)),
        alertsError: null,
      }));
      return true;
    } catch (err) {
      const message =
        err instanceof ApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : 'Failed to create alert.';
      set((s) => ({
        alerts: s.alerts.filter((a) => a.id !== optimisticId),
        alertsError: message,
      }));
      return false;
    }
  },

  toggleAlertActive: async (id) => {
    const existing = get().alerts.find((a) => a.id === id);
    if (!existing) return false;
    const prevActive = existing.active !== false;
    const nextActive = !prevActive;

    set((s) => ({
      alertsError: null,
      alerts: s.alerts.map((a) => (a.id === id ? { ...a, active: nextActive } : a)),
    }));

    try {
      const res = await apiClient.updateAlert(id, { active: nextActive });
      const updated = mapServerAlertToWorkspaceAlert(res.alert);
      set((s) => ({
        alerts: s.alerts.map((a) => (a.id === id ? updated : a)),
        alertsError: null,
      }));
      return true;
    } catch (err) {
      const message =
        err instanceof ApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : 'Failed to update alert.';
      set((s) => ({
        alerts: s.alerts.map((a) => (a.id === id ? { ...a, active: prevActive } : a)),
        alertsError: message,
      }));
      return false;
    }
  },

  deletePersistedAlert: async (id) => {
    const prevAlerts = get().alerts;
    const idx = prevAlerts.findIndex((a) => a.id === id);
    if (idx === -1) return false;

    set((s) => ({
      alertsError: null,
      alerts: s.alerts.filter((a) => a.id !== id),
    }));

    try {
      await apiClient.deleteAlert(id);
      return true;
    } catch (err) {
      const message =
        err instanceof ApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : 'Failed to delete alert.';
      set({
        alerts: prevAlerts,
        alertsError: message,
      });
      return false;
    }
  },

  clearAlertsError: () => set({ alertsError: null }),

  appendAIMessage: (msg) =>
    set((s) => ({ aiMessages: [...s.aiMessages, msg] })),

  clearAIMessages: () => set({ aiMessages: [] }),
  setBqSql: (bqSql) => set({ bqSql }),
  setBqResult: (bqResult) => set({ bqResult }),
  setBqDryRun: (bqDryRun) => set({ bqDryRun }),
  setBqError: (bqError) => set({ bqError }),
  setBqLoading: (bqLoading) => set({ bqLoading }),

  setMasterPromptDraft: (masterPromptDraft) => set({ masterPromptDraft }),
  setBacktestReport: (backtestReport) =>
    set((s) => ({
      backtestReport,
      loadedStrategy: backtestReport
        ? {
            spec: backtestReport.spec,
            masterPrompt:
              s.masterPromptDraft?.masterPrompt ??
              `Approved ${backtestReport.strategyName} (${backtestReport.symbol} · ${backtestReport.timeframe})`,
            loadedAt: new Date().toISOString(),
            reportSummary: {
              totalTrades: backtestReport.all.totalTrades,
              winRatePct: backtestReport.all.percentProfitable,
              profitFactor: backtestReport.all.profitFactor,
              netProfitPercent: backtestReport.all.netProfitPercent,
              maxDrawdownPercent: backtestReport.maxDrawdownPercent,
              sharpeRatio: backtestReport.sharpeRatio,
              barCount: backtestReport.barCount,
              startTime: backtestReport.startTime,
              endTime: backtestReport.endTime,
              grade: backtestReport.scorecard?.grade,
            },
          }
        : s.loadedStrategy,
    })),

  setLoadedStrategy: (loadedStrategy) => set({ loadedStrategy }),

  startForwardTest: async (strategyOverride, aiProvider) => {
    const state = get();
    const target =
      strategyOverride ??
      state.loadedStrategy ??
      (state.masterPromptDraft
        ? {
            spec: state.masterPromptDraft.compiledSpec,
            masterPrompt: state.masterPromptDraft.masterPrompt,
            loadedAt: new Date().toISOString(),
          }
        : null);
    if (!target) return;

    set({
      loadedStrategy: target,
      forwardTestActive: true,
      forwardTestStartedAt: new Date().toISOString(),
      ...(aiProvider ? { forwardTestAiProvider: aiProvider } : {}),
      activeBottomTab: 'forward_test',
      bottomDrawerOpen: true,
    });

    try {
      const deployed = await apiClient.deployPaperBot({
        name: `Forward Demo · ${target.spec.name}`,
        symbol: target.spec.symbol || state.symbol,
        timeframe: target.spec.timeframe || state.timeframe,
        spec: target.spec,
        approvedMasterPrompt: target.masterPrompt || `Approved Forward Demo ${target.spec.name}`,
      });
      if (deployed.ok) {
        set({ paperAccount: deployed.state });
        const evalBars = state.bars.slice(-500);
        if (evalBars.length >= 10) {
          const evaluated = await apiClient.evaluatePaperBots({
            symbol: target.spec.symbol || state.symbol,
            timeframe: target.spec.timeframe || state.timeframe,
            bars: evalBars,
            livePrice: evalBars[evalBars.length - 1]?.close,
          });
          if (evaluated.ok) set({ paperAccount: evaluated.state });
        }
      }
    } catch {
      // Forward test UI still opens cleanly even if risk-gated
    }
  },

  stopForwardTest: () => set({ forwardTestActive: false }),
  setForwardTestAiProvider: (forwardTestAiProvider) => set({ forwardTestAiProvider }),
  setBacktestMarkersVisible: (backtestMarkersVisible) => set({ backtestMarkersVisible }),
  setSelectedBacktestTradeNumber: (selectedBacktestTradeNumber) =>
    set({ selectedBacktestTradeNumber }),
  setPaperAccount: (paperAccount) => set({ paperAccount }),

  refreshPaperAccount: async () => {
    if (useAuthStore.getState().status !== 'authenticated') return;
    try {
      const res = await apiClient.getPaperState();
      if (res.ok) set({ paperAccount: res.state });
    } catch {
      // Ignore offline/unit test initialization errors
    }
  },

  executeAIChartActions: async (actions) => {
    for (const act of actions) {
      if (act.type === 'open_backtester') {
        set({ activeBottomTab: 'backtester', bottomDrawerOpen: true });
        continue;
      }
      if (act.type === 'open_autotrade') {
        set({ activeBottomTab: 'forward_test', bottomDrawerOpen: true });
        continue;
      }
      if (act.type === 'start_forward_test') {
        await get().startForwardTest();
        continue;
      }
      if (act.type === 'load_strategy_and_backtest') {
        const draft = act.payload.draft as MasterPromptDraft | undefined;
        const report = act.payload.report as BacktestReport | undefined;
        if (draft && report) {
          set({
            masterPromptDraft: draft,
            backtestReport: report,
            loadedStrategy: {
              spec: draft.compiledSpec,
              masterPrompt: draft.masterPrompt,
              loadedAt: new Date().toISOString(),
            },
            backtestMarkersVisible: true,
            activeBottomTab: 'backtester',
            bottomDrawerOpen: true,
          });
        }
        continue;
      }
      if (act.type === 'sync_paper_account') {
        const paperState = act.payload.state as PaperAccountState | undefined;
        const openDrawer = Boolean(act.payload.openDrawer);
        const activateForwardTest = Boolean(act.payload.activateForwardTest);
        const loadedStrat = act.payload.loadedStrategy as LoadedBacktestStrategy | undefined;
        set((s) => ({
          ...(paperState ? { paperAccount: paperState } : {}),
          ...(loadedStrat ? { loadedStrategy: loadedStrat } : {}),
          ...(activateForwardTest
            ? {
                forwardTestActive: true,
                forwardTestStartedAt: s.forwardTestStartedAt ?? new Date().toISOString(),
              }
            : {}),
          ...(openDrawer ? { activeBottomTab: 'forward_test', bottomDrawerOpen: true } : {}),
        }));
        continue;
      }
      if (act.type === 'apply_bq_overlay') {
        const overlay = act.payload.overlay as ChartOverlayData | undefined;
        if (overlay) {
          set({ chartOverlay: overlay, overlayVisible: true });
        }
        continue;
      }
      if (act.type === 'set_overlay_state') {
        set((s) => ({
          showSmcOverlay:
            typeof act.payload.showSmcOverlay === 'boolean'
              ? act.payload.showSmcOverlay
              : s.showSmcOverlay,
          showVolumeProfile:
            typeof act.payload.showVolumeProfile === 'boolean'
              ? act.payload.showVolumeProfile
              : s.showVolumeProfile,
          showSessionsOverlay:
            typeof act.payload.showSessionsOverlay === 'boolean'
              ? act.payload.showSessionsOverlay
              : s.showSessionsOverlay,
        }));
        continue;
      }
      if (act.type === 'set_chart_style') {
        const style = String(act.payload.style ?? '') as ChartStyle;
        if (style) get().setChartStyle(style);
        continue;
      }
      if (act.type === 'toggle_smc') {
        set((s) => ({ showSmcOverlay: !s.showSmcOverlay }));
        continue;
      }
      if (act.type === 'toggle_vp') {
        set((s) => ({ showVolumeProfile: !s.showVolumeProfile }));
        continue;
      }
      if (act.type === 'toggle_sessions') {
        set((s) => ({ showSessionsOverlay: !s.showSessionsOverlay }));
        continue;
      }
      if (act.type === 'start_replay') {
        get().startReplay();
        continue;
      }
      if (act.type === 'clear_drawings') {
        get().removeAllDrawings();
        continue;
      }
      if (act.type === 'switch_symbol') {
        const nextSym = String(act.payload.symbol ?? '').trim().toUpperCase();
        if (nextSym && nextSym !== get().symbol.toUpperCase()) {
          await get().setSymbol(nextSym);
        }
        continue;
      }
      if (act.type === 'set_timeframe') {
        const nextTf = String(act.payload.timeframe ?? '') as Timeframe;
        if (nextTf && nextTf !== get().timeframe) {
          await get().setTimeframe(nextTf);
        }
        continue;
      }
      if (act.type === 'remove_indicator') {
        const targetType = String(act.payload.indicatorType ?? act.payload.id ?? '').toLowerCase();
        if (targetType) {
          const matching = get().indicators.filter(
            (ind) =>
              ind.id.toLowerCase() === targetType || ind.instanceId.toLowerCase() === targetType,
          );
          for (const ind of matching) {
            get().removeIndicator(ind.instanceId);
          }
        }
        continue;
      }
      if (act.type === 'add_indicator') {
        const indType = String(
          act.payload.indicatorType ?? act.payload.id ?? 'ema',
        ).toLowerCase() as IndicatorType;
        const pane = INDICATOR_CATALOG.find((c) => c.id === indType)?.pane ?? 'main';
        const period = Number(act.payload.period ?? 20);
        get().addIndicator({
          id: indType,
          name: String(
            act.payload.name ??
              (indType === 'vwap' || indType === 'macd' || indType === 'volume'
                ? indType.toUpperCase()
                : `${indType.toUpperCase()} ${period}`),
          ),
          pane,
          visible: true,
          color: String(act.payload.color ?? '#2962ff'),
          params:
            indType === 'vwap' || indType === 'volume'
              ? {}
              : indType === 'macd'
                ? { fast: 12, slow: 26, signal: 9 }
                : indType === 'bb'
                  ? { period: period || 20, stdDev: 2 }
                  : indType === 'supertrend'
                    ? { period: period || 10, multiplier: 3 }
                    : { period },
        });
        continue;
      }

      // Always read fresh store state AFTER any awaited symbol/timeframe switches
      const curState = get();
      const bars = curState.bars;
      const latestBar = bars[bars.length - 1];
      const firstBar = bars[Math.max(0, bars.length - 40)] ?? bars[0];

      if (act.type === 'create_alert') {
        const price = Number(act.payload.targetPrice ?? act.payload.price ?? latestBar?.close ?? 0);
        const cond = act.payload.condition === 'below' ? 'below' : 'above';
        const sym = String(act.payload.symbol ?? curState.symbol).trim().toUpperCase();
        if (price > 0) {
          curState.addAlert({
            symbol: sym,
            condition: cond,
            targetPrice: price,
            note: String(act.payload.note ?? act.label),
          });
        }
        continue;
      }

      if (!latestBar) continue;

      if (act.type === 'draw_hline') {
        const price = Number(act.payload.price ?? latestBar.close);
        curState.addDrawing({
          id: `ai-draw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          tool: 'hline',
          symbol: curState.symbol,
          timeframe: curState.timeframe,
          points: [{ time: latestBar.time, price }],
          color: String(act.payload.color ?? '#f59e0b'),
          lineWidth: 1.5,
          text: String(act.payload.label ?? act.label),
          visible: true,
          locked: false,
        });
      } else if (act.type === 'draw_trendline' && firstBar) {
        curState.addDrawing({
          id: `ai-draw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          tool: 'trendline',
          symbol: curState.symbol,
          timeframe: curState.timeframe,
          points: [
            {
              time: Number(act.payload.t1 ?? firstBar.time),
              price: Number(act.payload.p1 ?? firstBar.low),
            },
            {
              time: Number(act.payload.t2 ?? latestBar.time),
              price: Number(act.payload.p2 ?? latestBar.high),
            },
          ],
          color: String(act.payload.color ?? '#2962ff'),
          lineWidth: 2,
          visible: true,
          locked: false,
        });
      } else if (act.type === 'draw_fib' && firstBar) {
        curState.addDrawing({
          id: `ai-draw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          tool: 'fib',
          symbol: curState.symbol,
          timeframe: curState.timeframe,
          points: [
            {
              time: Number(act.payload.t1 ?? firstBar.time),
              price: Number(act.payload.p1 ?? firstBar.low),
            },
            {
              time: Number(act.payload.t2 ?? latestBar.time),
              price: Number(act.payload.p2 ?? latestBar.high),
            },
          ],
          color: String(act.payload.color ?? '#f59e0b'),
          lineWidth: 1.5,
          visible: true,
          locked: false,
        });
      } else if (act.type === 'draw_position') {
        const rawEntry = Number(act.payload.entry ?? latestBar.close);
        const side = act.payload.side === 'short' ? 'short_position' : 'long_position';
        const posSide = side === 'short_position' ? 'short' : 'long';
        const rawTarget = Number(
          act.payload.target ?? (posSide === 'long' ? rawEntry * 1.04 : rawEntry * 0.96),
        );
        const rawStop = Number(
          act.payload.stop ?? (posSide === 'long' ? rawEntry * 0.98 : rawEntry * 1.02),
        );
        const step =
          bars.length > 1
            ? Math.max(60, bars[bars.length - 1].time - bars[bars.length - 2].time)
            : 3600;
        const tickSize = inferTickSize(curState.symbol, rawEntry);
        const geom = normalizePositionGeometry(
          posSide,
          {
            leftTime: latestBar.time,
            rightTime: latestBar.time + step * 14,
            entry: rawEntry,
            target: rawTarget,
            stop: rawStop,
          },
          tickSize,
        );
        const acctSize = Number(
          act.payload.accountSize ?? curState.paperAccount?.equity ?? 100_000,
        );
        const riskPct = Number(act.payload.riskPct ?? 1.0);
        curState.addDrawing({
          id: `ai-pos-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          tool: side,
          symbol: curState.symbol,
          timeframe: curState.timeframe,
          points: [
            { time: geom.leftTime, price: geom.entry },
            { time: geom.rightTime, price: geom.target },
            { time: geom.rightTime, price: geom.stop },
          ],
          stopPrice: geom.stop,
          targetPrice: geom.target,
          text: typeof act.payload.label === 'string' ? act.payload.label : undefined,
          accountSize: acctSize,
          riskMode: 'percent',
          riskValue: riskPct,
          tickSize,
          showStats: true,
          alwaysShowStats: true,
          color: posSide === 'long' ? '#089981' : '#f23645',
          lineWidth: 1.5,
          visible: true,
          locked: false,
        });
      }
    }
  },

  toggleVolumeProfile: () => set((s) => ({ showVolumeProfile: !s.showVolumeProfile })),
  toggleSmcOverlay: () => set((s) => ({ showSmcOverlay: !s.showSmcOverlay })),
  toggleSessionsOverlay: () => set((s) => ({ showSessionsOverlay: !s.showSessionsOverlay })),
  setChartWhyInspectMode: (chartWhyInspectMode) => set({ chartWhyInspectMode }),
  setInspectedBarIndex: (inspectedBarIndex) => set({ inspectedBarIndex }),
  toggleBottomDrawerExpanded: () =>
    set((s) => ({ bottomDrawerExpanded: !s.bottomDrawerExpanded })),
  setGoToDateTimestamp: (goToDateTimestamp) => set({ goToDateTimestamp }),

  startReplay: (startIndex) => {
    const total = get().bars.length;
    if (total < 10) return;
    const defaultStart = Math.max(15, Math.min(total - 5, Math.floor(total * 0.72)));
    const idx =
      startIndex !== undefined
        ? Math.max(5, Math.min(total, Math.floor(startIndex)))
        : defaultStart;
    set({
      replayActive: true,
      replayIndex: idx,
      replayPlaying: false,
      seriesRevision: get().seriesRevision + 1,
    });
  },

  stopReplay: () =>
    set((s) => ({
      replayActive: false,
      replayPlaying: false,
      replayIndex: s.bars.length,
      seriesRevision: s.seriesRevision + 1,
    })),

  stepReplay: (delta = 1) => {
    const state = get();
    if (!state.replayActive) return;
    const total = state.bars.length;
    const next = Math.max(5, Math.min(total, state.replayIndex + delta));
    set({
      replayIndex: next,
      replayPlaying: next >= total ? false : state.replayPlaying,
      seriesRevision: state.seriesRevision + 1,
    });
  },

  setReplayIndex: (idx) => {
    const state = get();
    const total = Math.max(5, state.bars.length);
    set({
      replayIndex: Math.max(5, Math.min(total, Math.floor(idx))),
      seriesRevision: state.seriesRevision + 1,
    });
  },

  setReplayPlaying: (replayPlaying) => set({ replayPlaying }),
  setReplaySpeedMs: (replaySpeedMs) => set({ replaySpeedMs }),

  refreshAgentProviders: async () => {
    try {
      const res = await apiClient.getAgentProviders();
      if (res.ok) {
        const geminiEntry = res.providers.find((p) => p.id === 'gemini');
        const opencodeEntry = res.providers.find((p) => p.id === 'opencode');
        set((s) => ({
          activeAgentProvider: res.activeProvider,
          agentProviders: res.providers,
          connectionStatuses: {
            ...s.connectionStatuses,
            gemini: geminiEntry?.configured ? 'connected' : 'disconnected',
            opencode: opencodeEntry?.configured ? 'connected' : 'disconnected',
          },
        }));
      }
    } catch {
      // Non-fatal during offline/unit test initialization
    }
  },

  setActiveAgentProvider: async (provider) => {
    set({ activeAgentProvider: provider });
    try {
      const res = await apiClient.updateAgentProvider({ provider, setActive: true });
      if (res.ok) {
        set({
          activeAgentProvider: res.activeProvider,
          agentProviders: res.providers,
        });
      }
    } catch {
      // Keep local selection responsive even on transient error
    }
  },

  refreshConnectionsStatus: async () => {
    if (useAuthStore.getState().status !== 'authenticated') return;
    try {
      const [providersRes, cfg] = await Promise.all([
        apiClient.getAgentProviders().catch(() => null),
        apiClient.getConnections().catch(() => null),
      ]);
      const geminiEntry = providersRes?.providers.find((p) => p.id === 'gemini');
      const opencodeEntry = providersRes?.providers.find((p) => p.id === 'opencode');
      set((s) => ({
        ...(providersRes?.ok
          ? {
              activeAgentProvider: providersRes.activeProvider,
              agentProviders: providersRes.providers,
            }
          : {}),
        connectionStatuses: {
          ...s.connectionStatuses,
          gemini: geminiEntry?.configured ? 'connected' : 'disconnected',
          opencode: opencodeEntry?.configured ? 'connected' : 'disconnected',
          bigquery: cfg?.bigquery.mode === 'sandbox' ? 'sandbox' : 'sandbox',
        },
      }));
    } catch {
      // Non-fatal during offline/unit test initialization
    }
  },
}));

// ---------------------------------------------------------------------------
// Drawing persistence
//
// Drawings previously lived only in memory, so every refresh wiped the user's
// analysis. Persist a small versioned envelope (not raw state) and debounce
// writes so high-frequency drag updates stay cheap.
// ---------------------------------------------------------------------------
let drawingsPersistTimer: ReturnType<typeof setTimeout> | null = null;

function writeDrawingsNow(): void {
  if (useAuthStore.getState().status !== 'authenticated') return;
  try {
    safeSetStorage(
      STORAGE_DRAWINGS_KEY,
      JSON.stringify({
        version: DRAWINGS_SCHEMA_VERSION,
        savedAt: Date.now(),
        drawings: useWorkspaceStore.getState().drawings.slice(-MAX_PERSISTED_DRAWINGS),
      }),
    );
  } catch {
    // Ignore quota / serialization failures; the chart keeps working.
  }
}

function flushDrawingsPersist(): void {
  if (drawingsPersistTimer !== null) {
    clearTimeout(drawingsPersistTimer);
    drawingsPersistTimer = null;
    writeDrawingsNow();
  }
  if (useAuthStore.getState().status !== 'authenticated') return;
  const cur = useWorkspaceStore.getState();
  if (!cur.workspaceHydrated || isHydratingFromServer) return;

  if (layoutSyncTimer !== null && typeof globalThis.fetch === 'function') {
    clearTimeout(layoutSyncTimer);
    layoutSyncTimer = null;
    const csrfToken = readCsrfTokenFromCookie();
    void globalThis
      .fetch('/api/workspace/layouts/active', {
        method: 'PUT',
        credentials: 'include',
        keepalive: true,
        headers: {
          'Content-Type': 'application/json',
          ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
        },
        body: JSON.stringify({
          symbol: cur.symbol,
          timeframe: cur.timeframe,
          chartStyle: cur.chartStyle,
          indicators: cur.indicators,
          drawings: cur.drawings.slice(-MAX_PERSISTED_DRAWINGS),
          appearance: {
            showGrid: cur.showGrid,
            showBidAskPill: cur.showBidAskPill,
          },
        }),
      })
      .catch(() => {});
  }

  if (watchlistSyncTimer !== null && typeof globalThis.fetch === 'function') {
    clearTimeout(watchlistSyncTimer);
    watchlistSyncTimer = null;
    const csrfToken = readCsrfTokenFromCookie();
    void globalThis
      .fetch('/api/workspace/watchlist', {
        method: 'PUT',
        credentials: 'include',
        keepalive: true,
        headers: {
          'Content-Type': 'application/json',
          ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
        },
        body: JSON.stringify({ symbols: cur.watchlistTickers }),
      })
      .catch(() => {});
  }
}

if (typeof globalThis.localStorage !== 'undefined') {
  useWorkspaceStore.subscribe((state, previous) => {
    if (state.drawings === previous.drawings) return;
    if (useAuthStore.getState().status !== 'authenticated') return;
    if (drawingsPersistTimer !== null) clearTimeout(drawingsPersistTimer);
    drawingsPersistTimer = setTimeout(() => {
      drawingsPersistTimer = null;
      writeDrawingsNow();
    }, DRAWINGS_PERSIST_DELAY_MS);
  });

  if (typeof globalThis.addEventListener === 'function') {
    globalThis.addEventListener('pagehide', flushDrawingsPersist);
  }
}

// ---------------------------------------------------------------------------
// Authenticated Server Persistence (Debounced Layout & Watchlist Sync)
// ---------------------------------------------------------------------------
useWorkspaceStore.subscribe((state, previous) => {
  if (isHydratingFromServer || !state.workspaceHydrated) return;
  if (useAuthStore.getState().status !== 'authenticated') return;

  const layoutChanged =
    state.symbol !== previous.symbol ||
    state.timeframe !== previous.timeframe ||
    state.chartStyle !== previous.chartStyle ||
    state.indicators !== previous.indicators ||
    state.drawings !== previous.drawings;

  if (layoutChanged) {
    if (layoutSyncTimer !== null) clearTimeout(layoutSyncTimer);
    layoutSyncTimer = setTimeout(() => {
      layoutSyncTimer = null;
      if (isHydratingFromServer || useAuthStore.getState().status !== 'authenticated') return;
      const cur = useWorkspaceStore.getState();
      if (!cur.workspaceHydrated) return;
      void apiClient
        .saveActiveLayout({
          symbol: cur.symbol,
          timeframe: cur.timeframe,
          chartStyle: cur.chartStyle,
          indicators: cur.indicators,
          drawings: cur.drawings.slice(-MAX_PERSISTED_DRAWINGS),
          appearance: {
            showGrid: cur.showGrid,
            showBidAskPill: cur.showBidAskPill,
          },
        })
        .catch(() => {
          // Non-fatal background layout persistence error
        });
    }, LAYOUT_SYNC_DELAY_MS);
  }

  if (state.watchlistTickers !== previous.watchlistTickers) {
    if (watchlistSyncTimer !== null) clearTimeout(watchlistSyncTimer);
    watchlistSyncTimer = setTimeout(() => {
      watchlistSyncTimer = null;
      if (isHydratingFromServer || useAuthStore.getState().status !== 'authenticated') return;
      const cur = useWorkspaceStore.getState();
      if (!cur.workspaceHydrated) return;
      void apiClient.saveWatchlist(cur.watchlistTickers).catch(() => {
        // Non-fatal background watchlist persistence error
      });
    }, WATCHLIST_SYNC_DELAY_MS);
  }
});

// Clear all user-scoped state immediately whenever a session logs out, expires, or switches user
useAuthStore.subscribe((state, previous) => {
  const loggedOut = previous.status === 'authenticated' && state.status !== 'authenticated';
  const switchedUser =
    Boolean(previous.user?.id) &&
    Boolean(state.user?.id) &&
    previous.user?.id !== state.user?.id;

  if (loggedOut || switchedUser) {
    useWorkspaceStore.getState().resetForLogout();
  }
});

// Sync real-time SSE feed status / provider health events into the workspace store
onMarketStreamFeedStatus((payload) => {
  useWorkspaceStore.getState().applyMarketFeedStatus(payload);
});
