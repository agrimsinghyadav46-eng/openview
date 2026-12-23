import { aiTokens } from '../observability/metrics.js';
import crypto from 'node:crypto';
import {
  Type,
  ThinkingLevel,
  type Content,
  type FunctionDeclaration,
  type Schema,
} from '@google/genai';
import type {
  AgentFailoverRecord,
  AgentQuotaSummary,
  AgentSessionMessage,
  AgentStreamEvent,
  HardenedAgentRunRequest,
  HardenedAgentRunResponse,
  PendingAgentAction,
} from '../../shared/agentTypes.js';
import type {
  AIChartAction,
  AgentProviderId,
  AgentRunRequest,
  AgentToolStep,
  IndicatorType,
  OHLCVBar,
  Timeframe,
} from '../../shared/types.js';
import { QUOTE_CACHE_PREFIX, type CanonicalTick } from '../../shared/marketDataTypes.js';
import {
  buildWatchlistScanRow,
  computeMarketTelemetry,
  computeTradePlanSizing,
  detectClusteredLevels,
} from '../../shared/agentQuant.js';
import {
  runParameterSweep,
  runStrategyBacktest,
} from '../../shared/strategyEngine.js';
import { getCacheBus, type CacheBus } from '../cache/redisBus.js';
import { getDb, type AppDb } from '../db/client.js';
import { ssrfSafeFetch } from '../security/ssrf.js';
import {
  canonicalExecutionSymbol,
  getAccountSnapshot,
} from '../execution/executionService.js';
import type { DnsLookupFn } from '../security/ssrf.js';
import {
  AgentQuotaExceededError,
  AgentServiceError,
  assertUserWithinQuota,
  createPendingAction,
  estimateTextTokens,
  estimateTokenCostUsd,
  getUserQuotaSummary,
  recordAgentAuditLog,
  upsertAgentSession,
} from './agentQuotaAndAudit.js';
import { executeBigQuerySandbox } from './bigquerySandbox.js';
import {
  DEFAULT_GEMINI_MODEL,
  classifyGeminiError,
  getGeminiClient,
  withGeminiModelFailover,
} from './geminiClient.js';
import {
  getOHLCVBars,
  getUltraOHLCVBars,
  isValidTimeframe,
} from './marketData.js';
import {
  VALID_AGENT_PROVIDERS,
  assertSafeOpenCodeEndpoint,
  buildOpenCodeAuthHeaders,
  extractApiErrorMessage,
  getActiveAgentProvider,
  getActiveAgentProviderForUser,
  getProviderRuntimeConfig,
  getProviderRuntimeConfigForUser,
  isValidAgentProvider,
  scrubProviderSecrets,
  validateOpenCodeUrl,
  type ProviderRuntimeConfig,
} from './providerRegistry.js';
import { listDecryptedProviderConfigs } from './secretsStore.js';
import {
  auditStrategyDescriptionAndSpec,
  generateMasterPromptDraft,
} from './strategyCompiler.js';

const MAX_AGENT_TURNS = 6;
const PROVIDER_CALL_TIMEOUT_MS = 35_000;
const OPENCODE_SESSION_TIMEOUT_MS = 15_000;
const OPENCODE_MESSAGE_TIMEOUT_MS = 45_000;

export const AGENT_TOOL_COUNT = 13;

const VALID_INDICATORS: ReadonlySet<string> = new Set([
  'sma',
  'ema',
  'bb',
  'vwap',
  'supertrend',
  'rsi',
  'macd',
  'atr',
  'adx',
  'stoch',
  'volume',
]);

// ============================================================================
// Tool Declarations (Read-Only + Strictly Confirmation-Gated Mutating Tools)
// ============================================================================

export const AGENT_TOOL_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'get_market_analysis',
    description:
      'Fetch live OHLCV bars and compute complete quantitative telemetry for any symbol and timeframe: price, 20-bar change, EMA 9/20/50/200, RSI(14), ADX(14), ATR(14), VWAP, Bollinger Bands, MACD histogram, Supertrend direction, volume ratio, regime classification, bias score (-100..+100), clustered fractal support/resistance levels, Volume Profile (POC/VAH/VAL), and swing highs/lows.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        symbol: {
          type: Type.STRING,
          description: 'Ticker symbol such as AAPL, NVDA, BTCUSDT, ETHUSDT, EURUSD, SPY, QQQ, TSLA.',
        },
        timeframe: {
          type: Type.STRING,
          description: 'Chart timeframe: 1m, 5m, 15m, 1h, 4h, 1D, 1W, or 1M.',
        },
      },
      required: ['symbol'],
    },
  },
  {
    name: 'scan_watchlist',
    description:
      'Quantitatively scan multiple symbols in parallel on a given timeframe, computing trend alignment, ADX strength, RSI zone, volume ratio, and bias score, and return a ranked opportunity list sorted by conviction.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        symbols: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description:
            'Optional list of ticker symbols to scan. If omitted, scans the user watchlist.',
        },
        timeframe: {
          type: Type.STRING,
          description: 'Timeframe to scan (default: active chart timeframe).',
        },
      },
    },
  },
  {
    name: 'compile_and_backtest_strategy',
    description:
      'Compile a plain-English quantitative trading strategy into a strict zero-lookahead rule specification, audit it for lookahead bias and contradictions, run a real bar-by-bar backtest on historical market data, load the results + equity curve + trade markers directly onto the user chart and Strategy Tester drawer, and return full performance metrics and sample trade traces.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        description: {
          type: Type.STRING,
          description:
            'Concrete strategy rules in plain English (e.g., "Buy when EMA 9 crosses above EMA 21 and RSI 14 > 50 and ADX 14 > 20; exit when EMA 9 crosses below EMA 21; stop loss 2%, take profit 5%").',
        },
        symbol: {
          type: Type.STRING,
          description: 'Ticker symbol to backtest (defaults to active chart symbol).',
        },
        timeframe: {
          type: Type.STRING,
          description: 'Timeframe to backtest (defaults to active chart timeframe).',
        },
        historyLimit: {
          type: Type.INTEGER,
          description: 'Number of historical bars to test (between 200 and 15000, default 1500).',
        },
      },
      required: ['description'],
    },
  },
  {
    name: 'optimize_strategy_parameters',
    description:
      'Run a real server-side parameter sweep across stop-loss %, take-profit %, and indicator periods on a compiled strategy to discover the top risk-adjusted parameter sets ranked by Sharpe ratio, Profit Factor, or Net Profit.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        description: {
          type: Type.STRING,
          description:
            'Optional strategy description to compile first if no strategy is currently loaded.',
        },
        symbol: { type: Type.STRING },
        timeframe: { type: Type.STRING },
        metric: {
          type: Type.STRING,
          description:
            'Optimization objective: sharpeRatio, profitFactor, netProfitPercent, or maxDrawdownPercent.',
        },
      },
    },
  },
  {
    name: 'control_chart',
    description:
      'Control the live trading terminal UI directly: switch symbol, change timeframe, change chart style, add/remove technical indicators, enable/disable Smart Money Concepts (SMC), Volume Profile (VP), or Session Killzones overlays, clear drawings, or start Bar Replay.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        switchSymbol: {
          type: Type.STRING,
          description: 'Switch the active chart to this ticker symbol.',
        },
        setTimeframe: {
          type: Type.STRING,
          description: 'Change active timeframe: 1m, 5m, 15m, 1h, 4h, 1D, 1W, 1M.',
        },
        chartStyle: {
          type: Type.STRING,
          description: 'Set chart series style: candles, hollow_candles, bars, line, area.',
        },
        addIndicators: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              type: {
                type: Type.STRING,
                description:
                  'Indicator id: sma, ema, bb, vwap, supertrend, rsi, macd, atr, adx, stoch, volume.',
              },
              period: { type: Type.INTEGER },
              color: { type: Type.STRING },
            },
            required: ['type'],
          },
          description: 'Indicators to add to the chart.',
        },
        removeIndicatorType: {
          type: Type.STRING,
          description: 'Remove an active indicator by type (e.g., rsi, ema, bb).',
        },
        showSmc: { type: Type.BOOLEAN, description: 'Enable or disable Smart Money Concepts overlay.' },
        showVolumeProfile: { type: Type.BOOLEAN, description: 'Enable or disable Volume Profile.' },
        showSessions: { type: Type.BOOLEAN, description: 'Enable or disable Session Killzones & PDH/PDL.' },
        clearDrawings: { type: Type.BOOLEAN, description: 'Remove all user/AI drawings on the chart.' },
        startReplay: { type: Type.BOOLEAN, description: 'Start interactive zero-lookahead Bar Replay.' },
      },
    },
  },
  {
    name: 'draw_chart_annotations',
    description:
      'Draw quantitative annotations directly onto the live chart canvas: auto-clustered Support/Resistance levels, custom horizontal price lines, Swing Fibonacci retracements, or a true 3-anchor Long/Short Position trade plan with exact Entry, Stop Loss, Take Profit, account risk sizing, and R:R ratio.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        symbol: { type: Type.STRING, description: 'Target symbol (defaults to active symbol).' },
        timeframe: { type: Type.STRING, description: 'Target timeframe (defaults to active timeframe).' },
        autoSupportResistance: {
          type: Type.BOOLEAN,
          description: 'Automatically detect and plot ATR-clustered fractal S/R levels.',
        },
        autoFibonacci: {
          type: Type.BOOLEAN,
          description: 'Automatically plot swing Fibonacci retracement across the recent 90-bar swing.',
        },
        horizontalLines: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              price: { type: Type.NUMBER },
              label: { type: Type.STRING },
              color: { type: Type.STRING },
            },
            required: ['price'],
          },
          description: 'Specific horizontal key levels to plot.',
        },
        positionSetup: {
          type: Type.OBJECT,
          description:
            'Plot a true 3-anchor TradingView Long or Short Position setup with Entry, Stop Loss, Take Profit, and position sizing.',
          properties: {
            side: { type: Type.STRING, description: 'long or short' },
            entry: { type: Type.NUMBER, description: 'Entry price.' },
            stop: { type: Type.NUMBER, description: 'Stop-loss invalidation price.' },
            target: { type: Type.NUMBER, description: 'Take-profit target price.' },
            riskPct: { type: Type.NUMBER, description: 'Account risk percent (default 1.0).' },
            label: { type: Type.STRING, description: 'Optional setup label.' },
          },
          required: ['side', 'entry', 'stop', 'target'],
        },
      },
    },
  },
  {
    name: 'get_account_snapshot',
    description:
      'Read-only inspection of the authenticated user trading account in PostgreSQL: cash balance, equity, buying power, broker mode (paper/live), risk limits, kill switch status, open positions, working orders, and deployed 24/7 trading bots.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        accountId: { type: Type.STRING, description: 'Optional specific trading account ID.' },
      },
    },
  },
  {
    name: 'place_order',
    description:
      'Propose a new trading order (market, limit, stop, or stop_limit) with optional bracket Stop-Loss / Take-Profit. STRICTLY CONFIRMATION-GATED: never executes directly; stages a PendingAgentAction confirmation card for the user to review and explicitly confirm or reject.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        symbol: { type: Type.STRING, description: 'Ticker symbol.' },
        side: { type: Type.STRING, description: 'buy (or long) or sell (or short).' },
        orderType: { type: Type.STRING, description: 'market, limit, stop, or stop_limit (default: market).' },
        qty: { type: Type.NUMBER, description: 'Order quantity in units/shares.' },
        notionalUsd: { type: Type.NUMBER, description: 'Optional USD size used to derive qty if qty is omitted.' },
        limitPrice: { type: Type.NUMBER, description: 'Limit price (required for limit / stop_limit).' },
        stopPrice: { type: Type.NUMBER, description: 'Stop trigger price (required for stop / stop_limit).' },
        stopLoss: { type: Type.NUMBER, description: 'Optional bracket stop-loss price.' },
        takeProfit: { type: Type.NUMBER, description: 'Optional bracket take-profit price.' },
        stopLossPct: { type: Type.NUMBER, description: 'Optional stop-loss percentage distance from entry.' },
        takeProfitPct: { type: Type.NUMBER, description: 'Optional take-profit percentage distance from entry.' },
        referencePrice: { type: Type.NUMBER, description: 'Optional reference/mark price for paper sizing.' },
        note: { type: Type.STRING, description: 'Execution rationale.' },
      },
      required: ['symbol', 'side'],
    },
  },
  {
    name: 'modify_order',
    description:
      'Propose modifying an existing working order by staging a cancel-and-replace PendingAgentAction. STRICTLY CONFIRMATION-GATED: never executes without explicit user confirmation.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        orderId: { type: Type.STRING, description: 'ID of the existing working order to replace.' },
        symbol: { type: Type.STRING },
        side: { type: Type.STRING, description: 'buy or sell.' },
        orderType: { type: Type.STRING, description: 'market, limit, stop, or stop_limit.' },
        qty: { type: Type.NUMBER },
        limitPrice: { type: Type.NUMBER },
        stopPrice: { type: Type.NUMBER },
        stopLoss: { type: Type.NUMBER },
        takeProfit: { type: Type.NUMBER },
        note: { type: Type.STRING },
      },
      required: ['orderId'],
    },
  },
  {
    name: 'cancel_order',
    description:
      'Propose cancelling an existing working order. STRICTLY CONFIRMATION-GATED: stages a PendingAgentAction confirmation card for the user to confirm or reject.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        orderId: { type: Type.STRING, description: 'Order ID to cancel.' },
        symbol: { type: Type.STRING, description: 'Optional ticker symbol for clarity.' },
        reason: { type: Type.STRING, description: 'Reason for cancelling.' },
      },
      required: ['orderId'],
    },
  },
  {
    name: 'deploy_trading_bot',
    description:
      'Compile and zero-lookahead audit a trading strategy, then propose deploying it as a 24/7 Trading Bot. STRICTLY CONFIRMATION-GATED: never creates or starts a bot directly; stages a PendingAgentAction confirmation card requiring explicit user approval.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        description: {
          type: Type.STRING,
          description:
            'Strategy rules in plain English (if omitted, uses the currently loaded backtested strategy).',
        },
        name: { type: Type.STRING, description: 'Bot display name.' },
        symbol: { type: Type.STRING },
        timeframe: { type: Type.STRING },
        status: { type: Type.STRING, description: 'Initial bot status after confirmation: running or paused (default running).' },
      },
    },
  },
  {
    name: 'create_price_alert',
    description:
      'Create a live-monitored price alert on the chart that triggers when crossed.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        symbol: { type: Type.STRING },
        condition: { type: Type.STRING, description: 'above (crossing up) or below (crossing down).' },
        targetPrice: { type: Type.NUMBER },
        note: { type: Type.STRING },
      },
      required: ['condition', 'targetPrice'],
    },
  },
  {
    name: 'run_analytics_sql',
    description:
      'Run a quant SQL forecast or anomaly detection query (AI.FORECAST or AI.DETECT_ANOMALIES) on the built-in analytics engine and overlay forecast bands or anomaly markers directly onto the chart.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        mode: {
          type: Type.STRING,
          description: 'forecast (AI.FORECAST price projection) or anomalies (AI.DETECT_ANOMALIES volume/price spikes).',
        },
        symbol: { type: Type.STRING },
        timeframe: { type: Type.STRING },
        horizon: { type: Type.INTEGER, description: 'Forecast horizon in bars (default 12).' },
      },
      required: ['mode'],
    },
  },
];

const AGENT_SYSTEM_INSTRUCTION = `You are TV Ultra, an autonomous institutional quantitative trading & market analysis agent embedded inside a live multi-asset trading terminal.

CRITICAL OPERATING PRINCIPLES:
1. ACT WITH QUANTITATIVE RIGOR. You have executable read-only tools for live market telemetry, watchlist scans, zero-lookahead backtesting, parameter optimization, account inspection, and chart annotations. Call tools directly instead of guessing.
2. MANDATORY HUMAN-IN-THE-LOOP CONFIRMATION GATE. All mutating trading tools (place_order, modify_order, cancel_order, deploy_trading_bot) NEVER execute orders or bots automatically. They stage a PendingAgentAction confirmation card that the user must explicitly confirm or reject. Never claim a staged order or bot has been executed or filled — tell the user clearly that confirmation is required.
3. ZERO FABRICATION. Every price, indicator value, support/resistance level, backtest metric, Sharpe ratio, drawdown, and account balance you report MUST come directly from tool outputs in this session. Never invent numbers or prices.
4. PRODUCTION RISK DISCIPLINE. For every trade plan or strategy, verify Reward:Risk >= 1.5 when possible, cite exact invalidation (stop-loss) levels, note sample-size warnings if a backtest has < 20 trades, and clearly distinguish paper/demo execution from live capital.
5. CONCISE, STRUCTURED OUTPUT. Present final findings clearly using compact markdown sections, clean bullet points, and exact tabular numbers (no fluff, no raw JSON code fences).`;

// ============================================================================
// Unified Provider Abstraction & Injectable Caller (For Deterministic Testing)
// ============================================================================

export interface AgentToolCallItem {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export type AgentTurnMessage =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string; toolCalls?: AgentToolCallItem[]; rawContent?: unknown }
  | {
      role: 'tool_results';
      results: Array<{
        callId: string;
        name: string;
        ok: boolean;
        response: Record<string, unknown>;
      }>;
    };

export interface AgentProviderTurnRequest {
  provider: AgentProviderId;
  model: string;
  config: ProviderRuntimeConfig;
  systemInstruction: string;
  messages: AgentTurnMessage[];
  turn: number;
  allowTools: boolean;
  thinkingLevel: 'LOW' | 'MEDIUM' | 'HIGH';
  signal: AbortSignal;
  dnsLookup?: DnsLookupFn;
  onToken?: (delta: string) => void;
}

export interface AgentProviderTurnResult {
  text: string;
  toolCalls: AgentToolCallItem[];
  modelUsed?: string;
  tokensIn?: number;
  tokensOut?: number;
  rawContent?: unknown;
  /** Set true if the provider already streamed text chunks via `onToken`. */
  streamedTokens?: boolean;
}

export type AgentProviderCaller = (
  req: AgentProviderTurnRequest,
) => Promise<AgentProviderTurnResult>;

export interface RunAutonomousTradingAgentOptions {
  userId?: string;
  db?: AppDb;
  cacheBus?: CacheBus;
  signal?: AbortSignal;
  dnsLookup?: DnsLookupFn;
  onEvent?: (event: AgentStreamEvent) => void;
  /** Optional injectable provider caller for deterministic tests without live API keys. */
  providerCaller?: AgentProviderCaller;
  /** Optional skip if caller already asserted quota (default false — always enforced). */
  skipQuotaCheck?: boolean;
}

export class AgentAbortedError extends Error {
  readonly code = 'ABORTED';
  constructor(message = 'Agent execution was cancelled.') {
    super(message);
    this.name = 'AgentAbortedError';
  }
}

export class ProviderCallError extends Error {
  readonly provider: AgentProviderId;
  readonly model: string;
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;

  constructor(params: {
    provider: AgentProviderId;
    model: string;
    status: number;
    code: string;
    message: string;
    retryable: boolean;
  }) {
    super(params.message);
    this.name = 'ProviderCallError';
    this.provider = params.provider;
    this.model = params.model;
    this.status = params.status;
    this.code = params.code;
    this.retryable = params.retryable;
  }
}

// ============================================================================
// Schema Converters & Abort Helpers
// ============================================================================

function convertGeminiSchemaToJsonSchema(schema?: Schema): Record<string, unknown> {
  if (!schema) {
    return { type: 'object', properties: {} };
  }
  const typeMap: Record<string, string> = {
    [Type.OBJECT]: 'object',
    [Type.STRING]: 'string',
    [Type.NUMBER]: 'number',
    [Type.INTEGER]: 'integer',
    [Type.BOOLEAN]: 'boolean',
    [Type.ARRAY]: 'array',
  };
  const out: Record<string, unknown> = {
    type: typeMap[String(schema.type)] ?? String(schema.type ?? 'object').toLowerCase(),
  };
  if (schema.description) out.description = schema.description;
  if (schema.properties) {
    const props: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(schema.properties)) {
      props[k] = convertGeminiSchemaToJsonSchema(v);
    }
    out.properties = props;
  }
  if (schema.items) {
    out.items = convertGeminiSchemaToJsonSchema(schema.items);
  }
  if (Array.isArray(schema.required) && schema.required.length > 0) {
    out.required = schema.required;
  }
  return out;
}

const OPENAI_TOOLS = AGENT_TOOL_DECLARATIONS.map((decl) => ({
  type: 'function' as const,
  function: {
    name: decl.name ?? '',
    description: decl.description ?? '',
    parameters: convertGeminiSchemaToJsonSchema(decl.parameters),
  },
}));

const ANTHROPIC_TOOLS = AGENT_TOOL_DECLARATIONS.map((decl) => ({
  name: decl.name ?? '',
  description: decl.description ?? '',
  input_schema: convertGeminiSchemaToJsonSchema(decl.parameters),
}));

function createLinkedAbortSignal(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void; wasTimeout: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;

  if (parentSignal?.aborted) {
    controller.abort(parentSignal.reason ?? new AgentAbortedError());
    return {
      signal: controller.signal,
      cleanup: () => {},
      wasTimeout: () => false,
    };
  }

  const onParentAbort = () => {
    controller.abort(parentSignal?.reason ?? new AgentAbortedError());
  };

  parentSignal?.addEventListener('abort', onParentAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Upstream provider request timed out after ${timeoutMs}ms.`));
  }, timeoutMs);
  timer.unref?.();

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    },
    wasTimeout: () => timedOut,
  };
}

function isAbortError(err: unknown, userSignal?: AbortSignal): boolean {
  if (userSignal?.aborted) return true;
  if (err instanceof AgentAbortedError) return true;
  if (err && typeof err === 'object') {
    const name = (err as { name?: string }).name;
    const code = (err as { code?: string }).code;
    if (name === 'AbortError' || code === 'ABORTED' || code === 'ABORT_ERR') {
      return true;
    }
  }
  return false;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new AgentAbortedError();
  }
}

function normalizeThinkingLevel(raw: unknown): 'LOW' | 'MEDIUM' | 'HIGH' {
  const upper = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (upper === 'HIGH') return 'HIGH';
  if (upper === 'MEDIUM') return 'MEDIUM';
  return 'LOW';
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 408 || status >= 500;
}

function classifyProviderException(
  err: unknown,
  provider: AgentProviderId,
  model: string,
  secret: string | null | undefined,
  userSignal?: AbortSignal,
): ProviderCallError {
  if (isAbortError(err, userSignal)) {
    throw new AgentAbortedError();
  }
  const extraSecrets = secret ? [secret] : [];
  if (err instanceof ProviderCallError) {
    const scrubbed = scrubProviderSecrets(err.message, extraSecrets);
    if (scrubbed === err.message) return err;
    return new ProviderCallError({
      provider: err.provider,
      model: err.model,
      status: err.status,
      code: err.code,
      message: scrubbed,
      retryable: err.retryable,
    });
  }
  if (provider === 'gemini') {
    const classified = classifyGeminiError(err, secret);
    return new ProviderCallError({
      provider,
      model,
      status: classified.status,
      code: classified.code,
      message: scrubProviderSecrets(classified.message, extraSecrets),
      retryable:
        classified.retryable ||
        isRetryableStatus(classified.status) ||
        classified.code === 'UNREACHABLE' ||
        classified.code === 'RATE_LIMITED',
    });
  }

  const rawMsg = err instanceof Error ? err.message : String(err);
  const statusMaybe =
    err && typeof err === 'object' && typeof (err as { status?: unknown }).status === 'number'
      ? Number((err as { status: number }).status)
      : err && typeof err === 'object' && typeof (err as { statusCode?: unknown }).statusCode === 'number'
        ? Number((err as { statusCode: number }).statusCode)
        : 502;
  const codeMaybe =
    err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
      ? String((err as { code: string }).code)
      : statusMaybe === 429
        ? 'RATE_LIMITED'
        : statusMaybe === 401
          ? 'AUTH_INVALID'
          : statusMaybe === 403
            ? 'FORBIDDEN'
            : 'UNREACHABLE';

  const lower = rawMsg.toLowerCase();
  const retryable =
    isRetryableStatus(statusMaybe) ||
    codeMaybe === 'RATE_LIMITED' ||
    codeMaybe === 'UNREACHABLE' ||
    codeMaybe === 'MISSING_CREDENTIALS' ||
    lower.includes('429') ||
    lower.includes('503') ||
    lower.includes('502') ||
    lower.includes('504') ||
    lower.includes('timeout') ||
    lower.includes('econnreset') ||
    lower.includes('fetch failed') ||
    lower.includes('network');

  return new ProviderCallError({
    provider,
    model,
    status: statusMaybe >= 400 && statusMaybe < 600 ? statusMaybe : 502,
    code: codeMaybe,
    message: scrubProviderSecrets(rawMsg || `${provider} request failed.`, extraSecrets),
    retryable,
  });
}

function emitTextAsTokens(
  text: string,
  onEvent: ((ev: AgentStreamEvent) => void) | undefined,
  signal: AbortSignal | undefined,
): void {
  if (!text || !onEvent) return;
  // Chunk cleanly by words/spaces (~48 chars per delta) so clients render smooth streaming output
  const parts = text.match(/(\S+\s*|\n+)/g) ?? [text];
  let buf = '';
  for (const part of parts) {
    if (signal?.aborted) return;
    buf += part;
    if (buf.length >= 48 || part.includes('\n')) {
      onEvent({ type: 'token', delta: buf });
      buf = '';
    }
  }
  if (buf && !signal?.aborted) {
    onEvent({ type: 'token', delta: buf });
  }
}

// ============================================================================
// Candidate Provider Resolution (Failover Ordering)
// ============================================================================

interface CandidateProviderEntry {
  provider: AgentProviderId;
  model: string;
  config: ProviderRuntimeConfig;
  configured: boolean;
  disabled: boolean;
}

function isRuntimeConfigUsable(cfg: ProviderRuntimeConfig): boolean {
  if (cfg.provider === 'opencode') {
    return Boolean(cfg.serverUrl && validateOpenCodeUrl(cfg.serverUrl).ok);
  }
  return Boolean(cfg.apiKey);
}

async function resolveCandidateProviders(params: {
  userId?: string;
  requestedProvider?: AgentProviderId;
  requestedModel?: string;
  db: AppDb;
}): Promise<{
  primaryRequested: AgentProviderId;
  candidates: CandidateProviderEntry[];
}> {
  const { userId, requestedProvider, requestedModel, db } = params;

  let activeProvider: AgentProviderId = 'gemini';
  const enabledByProvider = new Map<AgentProviderId, boolean>();
  const configByProvider = new Map<AgentProviderId, ProviderRuntimeConfig>();

  if (userId) {
    const [active, rows] = await Promise.all([
      getActiveAgentProviderForUser(userId, db),
      listDecryptedProviderConfigs(userId, { category: 'ai', db }),
    ]);
    activeProvider = active;
    for (const row of rows) {
      if (isValidAgentProvider(row.providerId)) {
        enabledByProvider.set(row.providerId, Boolean(row.enabled));
      }
    }
    for (const pid of VALID_AGENT_PROVIDERS) {
      const cfg = await getProviderRuntimeConfigForUser(userId, pid, db);
      configByProvider.set(pid, cfg);
    }
  } else {
    activeProvider = getActiveAgentProvider();
    for (const pid of VALID_AGENT_PROVIDERS) {
      configByProvider.set(pid, getProviderRuntimeConfig(pid));
    }
  }

  const primaryRequested: AgentProviderId = isValidAgentProvider(requestedProvider)
    ? requestedProvider
    : activeProvider;

  const order: AgentProviderId[] = [];
  const pushUnique = (pid: AgentProviderId) => {
    if (!order.includes(pid)) order.push(pid);
  };

  pushUnique(primaryRequested);
  pushUnique(activeProvider);
  // Add all explicitly configured & enabled providers for this user next
  for (const pid of VALID_AGENT_PROVIDERS) {
    const disabled = enabledByProvider.get(pid) === false;
    const cfg = configByProvider.get(pid)!;
    if (!disabled && isRuntimeConfigUsable(cfg)) {
      pushUnique(pid);
    }
  }

  const candidates: CandidateProviderEntry[] = order.map((pid) => {
    const cfg = configByProvider.get(pid)!;
    const disabled = enabledByProvider.get(pid) === false;
    const model =
      pid === primaryRequested && requestedModel && requestedModel.trim()
        ? requestedModel.trim()
        : cfg.model;
    return {
      provider: pid,
      model,
      config: cfg,
      configured: !disabled && isRuntimeConfigUsable(cfg),
      disabled,
    };
  });

  return { primaryRequested, candidates };
}

// ============================================================================
// Server-Side Provider Adapters (All Strictly AbortSignal-Threaded)
// ============================================================================

async function callGeminiProvider(req: AgentProviderTurnRequest): Promise<AgentProviderTurnResult> {
  const ai = getGeminiClient(
    req.config.apiKey
      ? {
          enabled: true,
          authMode: 'apiKey',
          apiKey: req.config.apiKey,
          model: req.model as 'gemini-4-hydrogen',
        }
      : undefined,
  );

  const contents: Content[] = [];
  for (const m of req.messages) {
    if (m.role === 'user') {
      contents.push({ role: 'user', parts: [{ text: m.text }] });
    } else if (m.role === 'assistant') {
      if (m.rawContent && typeof m.rawContent === 'object') {
        contents.push(m.rawContent as Content);
      } else {
        const parts: Array<Record<string, unknown>> = [];
        if (m.text) parts.push({ text: m.text });
        if (m.toolCalls?.length) {
          for (const tc of m.toolCalls) {
            parts.push({ functionCall: { id: tc.id, name: tc.name, args: tc.args } });
          }
        }
        contents.push({ role: 'model', parts: parts as Content['parts'] });
      }
    } else if (m.role === 'tool_results') {
      contents.push({
        role: 'user',
        parts: m.results.map((r) => ({
          functionResponse: {
            ...(r.callId ? { id: r.callId } : {}),
            name: r.name,
            response: r.response,
          },
        })),
      });
    }
  }

  const thinkingLevel =
    req.thinkingLevel === 'HIGH'
      ? ThinkingLevel.HIGH
      : req.thinkingLevel === 'MEDIUM'
        ? ThinkingLevel.MEDIUM
        : ThinkingLevel.LOW;

  const linked = createLinkedAbortSignal(req.signal, PROVIDER_CALL_TIMEOUT_MS);
  try {
    const { result: streamResult, modelUsed } = await withGeminiModelFailover(async (model) => {
      throwIfAborted(req.signal);
      const stream = await ai.models.generateContentStream({
        model,
        contents,
        config: {
          abortSignal: linked.signal,
          systemInstruction: req.systemInstruction,
          ...(req.allowTools
            ? { tools: [{ functionDeclarations: AGENT_TOOL_DECLARATIONS }] }
            : {}),
          thinkingConfig: { thinkingLevel },
        },
      });

      let fullText = '';
      let streamedAny = false;
      const toolCalls: AgentToolCallItem[] = [];
      let rawCandidateContent: Content | undefined;
      let tokensIn = 0;
      let tokensOut = 0;

      for await (const chunk of stream) {
        throwIfAborted(req.signal);
        const chunkText = chunk.text ?? '';
        if (chunkText) {
          fullText += chunkText;
          if (req.onToken) {
            streamedAny = true;
            req.onToken(chunkText);
          }
        }
        if (Array.isArray(chunk.functionCalls) && chunk.functionCalls.length > 0) {
          for (const fc of chunk.functionCalls) {
            toolCalls.push({
              id: fc.id || `gem-${toolCalls.length + 1}-${crypto.randomUUID().slice(0, 8)}`,
              name: fc.name || 'unknown',
              args:
                fc.args && typeof fc.args === 'object'
                  ? (fc.args as Record<string, unknown>)
                  : {},
            });
          }
        }
        const candContent = chunk.candidates?.[0]?.content;
        if (candContent) {
          rawCandidateContent = candContent;
        }
        const usage = chunk.usageMetadata as
          | { promptTokenCount?: number; candidatesTokenCount?: number }
          | undefined;
        if (usage) {
          if (typeof usage.promptTokenCount === 'number') tokensIn = usage.promptTokenCount;
          if (typeof usage.candidatesTokenCount === 'number') tokensOut = usage.candidatesTokenCount;
        }
      }

      aiTokens.inc({ model, direction: 'input' }, tokensIn);
      aiTokens.inc({ model, direction: 'output' }, tokensOut);
      return {
        text: fullText.trim(),
        toolCalls,
        tokensIn,
        tokensOut,
        rawContent: rawCandidateContent,
        streamedTokens: streamedAny,
      };
    }, req.model || DEFAULT_GEMINI_MODEL);

    return {
      ...streamResult,
      modelUsed,
    };
  } finally {
    linked.cleanup();
  }
}

async function callClaudeProvider(req: AgentProviderTurnRequest): Promise<AgentProviderTurnResult> {
  const apiKey = req.config.apiKey!;
  type AnthropicBlock =
    | { type: 'text'; text: string }
    | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
    | { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean };

  const messages: Array<{ role: 'user' | 'assistant'; content: string | AnthropicBlock[] }> = [];
  for (const m of req.messages) {
    if (m.role === 'user') {
      messages.push({ role: 'user', content: m.text });
    } else if (m.role === 'assistant') {
      if (Array.isArray(m.rawContent)) {
        messages.push({ role: 'assistant', content: m.rawContent as AnthropicBlock[] });
      } else {
        const blocks: AnthropicBlock[] = [];
        if (m.text) blocks.push({ type: 'text', text: m.text });
        if (m.toolCalls?.length) {
          for (const tc of m.toolCalls) {
            blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.args });
          }
        }
        messages.push({ role: 'assistant', content: blocks.length > 0 ? blocks : m.text });
      }
    } else if (m.role === 'tool_results') {
      messages.push({
        role: 'user',
        content: m.results.map((r) => ({
          type: 'tool_result' as const,
          tool_use_id: r.callId,
          content: JSON.stringify(r.response),
          ...(r.ok ? {} : { is_error: true }),
        })),
      });
    }
  }

  const linked = createLinkedAbortSignal(req.signal, PROVIDER_CALL_TIMEOUT_MS);
  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: req.model,
        max_tokens: 2048,
        system: req.systemInstruction,
        ...(req.allowTools ? { tools: ANTHROPIC_TOOLS } : {}),
        messages,
      }),
      signal: linked.signal,
    });

    if (!res.ok) {
      const errRaw = await res.text().catch(() => '');
      const cleanMsg = scrubProviderSecrets(
        extractApiErrorMessage(errRaw, `Claude API returned HTTP ${res.status}.`),
        [apiKey],
      );
      throw new ProviderCallError({
        provider: 'claude',
        model: req.model,
        status: res.status >= 400 && res.status < 600 ? res.status : 502,
        code:
          res.status === 401
            ? 'AUTH_INVALID'
            : res.status === 429
              ? 'RATE_LIMITED'
              : res.status >= 500
                ? 'UNREACHABLE'
                : 'UNKNOWN',
        message: cleanMsg,
        retryable: isRetryableStatus(res.status),
      });
    }

    const data = (await res.json()) as {
      content?: AnthropicBlock[];
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    const blocks = Array.isArray(data.content) ? data.content : [];
    const toolCalls: AgentToolCallItem[] = blocks
      .filter((b): b is Extract<AnthropicBlock, { type: 'tool_use' }> => b.type === 'tool_use')
      .map((b) => ({
        id: b.id,
        name: b.name,
        args: b.input && typeof b.input === 'object' ? b.input : {},
      }));

    const text = blocks
      .filter((b): b is Extract<AnthropicBlock, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
      .trim();

    return {
      text,
      toolCalls,
      modelUsed: req.model,
      tokensIn: data.usage?.input_tokens ?? 0,
      tokensOut: data.usage?.output_tokens ?? 0,
      rawContent: blocks,
      streamedTokens: false,
    };
  } finally {
    linked.cleanup();
  }
}

async function callOpenAICompatibleProvider(
  req: AgentProviderTurnRequest,
): Promise<AgentProviderTurnResult> {
  const apiKey = req.config.apiKey!;
  const endpoint =
    req.provider === 'groq'
      ? 'https://api.groq.com/openai/v1/chat/completions'
      : 'https://api.openai.com/v1/chat/completions';

  type OpenAIMessage = {
    role: 'system' | 'user' | 'assistant' | 'tool';
    content: string | null;
    tool_call_id?: string;
    tool_calls?: Array<{
      id: string;
      type: 'function';
      function: { name: string; arguments: string };
    }>;
  };

  const messages: OpenAIMessage[] = [{ role: 'system', content: req.systemInstruction }];
  for (const m of req.messages) {
    if (m.role === 'user') {
      messages.push({ role: 'user', content: m.text });
    } else if (m.role === 'assistant') {
      messages.push({
        role: 'assistant',
        content: m.text || null,
        ...(m.toolCalls?.length
          ? {
              tool_calls: m.toolCalls.map((tc) => ({
                id: tc.id,
                type: 'function' as const,
                function: { name: tc.name, arguments: JSON.stringify(tc.args) },
              })),
            }
          : {}),
      });
    } else if (m.role === 'tool_results') {
      for (const r of m.results) {
        messages.push({
          role: 'tool',
          tool_call_id: r.callId,
          content: JSON.stringify(r.response),
        });
      }
    }
  }

  const linked = createLinkedAbortSignal(req.signal, PROVIDER_CALL_TIMEOUT_MS);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: req.model,
        messages,
        ...(req.allowTools ? { tools: OPENAI_TOOLS, tool_choice: 'auto' } : {}),
      }),
      signal: linked.signal,
    });

    if (!res.ok) {
      const errRaw = await res.text().catch(() => '');
      const label = req.provider === 'groq' ? 'Groq' : 'OpenAI';
      const cleanMsg = scrubProviderSecrets(
        extractApiErrorMessage(errRaw, `${label} API returned HTTP ${res.status}.`),
        [apiKey],
      );
      throw new ProviderCallError({
        provider: req.provider,
        model: req.model,
        status: res.status >= 400 && res.status < 600 ? res.status : 502,
        code:
          res.status === 401
            ? 'AUTH_INVALID'
            : res.status === 429
              ? 'RATE_LIMITED'
              : res.status >= 500
                ? 'UNREACHABLE'
                : 'UNKNOWN',
        message: cleanMsg,
        retryable: isRetryableStatus(res.status),
      });
    }

    const data = (await res.json()) as {
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{
            id: string;
            type: 'function';
            function: { name: string; arguments: string };
          }>;
        };
      }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };

    const msg = data.choices?.[0]?.message;
    const toolCalls: AgentToolCallItem[] = (msg?.tool_calls ?? []).map((call) => {
      let parsedArgs: Record<string, unknown> = {};
      try {
        const raw = JSON.parse(call.function.arguments || '{}');
        if (raw && typeof raw === 'object') {
          parsedArgs = raw as Record<string, unknown>;
        }
      } catch {
        parsedArgs = {};
      }
      return {
        id: call.id,
        name: call.function.name,
        args: parsedArgs,
      };
    });

    return {
      text: (msg?.content ?? '').trim(),
      toolCalls,
      modelUsed: req.model,
      tokensIn: data.usage?.prompt_tokens ?? 0,
      tokensOut: data.usage?.completion_tokens ?? 0,
      streamedTokens: false,
    };
  } finally {
    linked.cleanup();
  }
}

async function callOpenCodeProvider(req: AgentProviderTurnRequest): Promise<AgentProviderTurnResult> {
  const safeEndpoint = await assertSafeOpenCodeEndpoint(req.config.serverUrl, {
    lookup: req.dnsLookup,
  });
  if (!safeEndpoint.ok) {
    throw new ProviderCallError({
      provider: 'opencode',
      model: req.model,
      status: 400,
      code: 'BAD_REQUEST',
      message: safeEndpoint.error,
      retryable: false,
    });
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    ...buildOpenCodeAuthHeaders(req.config),
  };

  const sessionSignal = createLinkedAbortSignal(req.signal, OPENCODE_SESSION_TIMEOUT_MS);
  let sessionId: string | undefined;
  try {
    const sessionRes = await fetch(`${safeEndpoint.normalized}/session`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'TV Ultra Agent Session' }),
      signal: sessionSignal.signal,
      redirect: 'error',
    });

    if (!sessionRes.ok) {
      const errText = await sessionRes.text().catch(() => '');
      throw new ProviderCallError({
        provider: 'opencode',
        model: req.model,
        status: sessionRes.status >= 400 && sessionRes.status < 600 ? sessionRes.status : 502,
        code: sessionRes.status === 401 ? 'AUTH_INVALID' : 'UNREACHABLE',
        message: scrubProviderSecrets(
          extractApiErrorMessage(errText, `OpenCode session creation failed (HTTP ${sessionRes.status}).`),
          req.config.apiKey ? [req.config.apiKey] : [],
        ),
        retryable: isRetryableStatus(sessionRes.status),
      });
    }

    const sessionData = (await sessionRes.json()) as { id?: string };
    sessionId = sessionData?.id;
    if (!sessionId) {
      throw new ProviderCallError({
        provider: 'opencode',
        model: req.model,
        status: 502,
        code: 'INVALID_RESPONSE',
        message: 'OpenCode server did not return a session ID.',
        retryable: true,
      });
    }
  } finally {
    sessionSignal.cleanup();
  }

  const transcript = req.messages
    .map((m) =>
      m.role === 'user'
        ? `USER:\n${m.text}`
        : m.role === 'assistant'
          ? `ASSISTANT:\n${m.text}`
          : `TOOLS:\n${JSON.stringify(m.results)}`,
    )
    .join('\n\n');

  const bodyPayload: Record<string, unknown> = {
    parts: [{ type: 'text', text: `${req.systemInstruction}\n\n${transcript}` }],
  };
  if (req.model && req.model !== 'auto' && req.model.includes('/')) {
    const [providerID, ...rest] = req.model.split('/');
    const modelID = rest.join('/');
    if (providerID && modelID) {
      bodyPayload.model = { providerID, modelID };
    }
  }

  const msgSignal = createLinkedAbortSignal(req.signal, OPENCODE_MESSAGE_TIMEOUT_MS);
  try {
    const msgRes = await ssrfSafeFetch(
      `${safeEndpoint.normalized}/session/${encodeURIComponent(sessionId)}/message`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(bodyPayload),
        signal: msgSignal.signal,
        redirect: 'error',
      },
    );

    if (!msgRes.ok) {
      const errText = await msgRes.text().catch(() => '');
      throw new ProviderCallError({
        provider: 'opencode',
        model: req.model,
        status: msgRes.status >= 400 && msgRes.status < 600 ? msgRes.status : 502,
        code: msgRes.status === 401 ? 'AUTH_INVALID' : 'UNREACHABLE',
        message: scrubProviderSecrets(
          extractApiErrorMessage(errText, `OpenCode message failed (HTTP ${msgRes.status}).`),
          req.config.apiKey ? [req.config.apiKey] : [],
        ),
        retryable: isRetryableStatus(msgRes.status),
      });
    }

    const msgData = (await msgRes.json()) as {
      parts?: Array<{ type?: string; text?: string }>;
      text?: string;
    };
    const extractedText =
      (Array.isArray(msgData.parts)
        ? msgData.parts
            .filter((p) => p?.type === 'text' && typeof p.text === 'string')
            .map((p) => p.text)
            .join('\n')
        : msgData.text) || '';

    return {
      text: extractedText.trim() || 'OpenCode completed the request.',
      toolCalls: [],
      modelUsed: req.model === 'auto' ? 'opencode' : req.model,
      streamedTokens: false,
    };
  } finally {
    msgSignal.cleanup();
  }
}

async function defaultProviderCaller(req: AgentProviderTurnRequest): Promise<AgentProviderTurnResult> {
  if (req.provider === 'gemini') return callGeminiProvider(req);
  if (req.provider === 'claude') return callClaudeProvider(req);
  if (req.provider === 'openai' || req.provider === 'groq') return callOpenAICompatibleProvider(req);
  return callOpenCodeProvider(req);
}

// ============================================================================
// Main Hardened Autonomous Trading Agent Entrypoint
// ============================================================================

export async function runAutonomousTradingAgent(
  req: HardenedAgentRunRequest,
  options: RunAutonomousTradingAgentOptions = {},
): Promise<{
  status: number;
  body: HardenedAgentRunResponse;
}> {
  const startedAt = Date.now();
  const db = options.db ?? getDb();
  const cacheBus = options.cacheBus ?? getCacheBus();
  const userId = options.userId;
  const signal = options.signal;
  const onEvent = options.onEvent;
  const providerCaller = options.providerCaller ?? defaultProviderCaller;

  const emit = (ev: AgentStreamEvent) => {
    try {
      onEvent?.(ev);
    } catch {
      // Never allow listener errors to destabilize agent execution
    }
  };

  const prompt = req.prompt?.trim();
  if (!prompt) {
    const errMsg = 'Prompt cannot be empty.';
    emit({ type: 'error', code: 'BAD_REQUEST', message: errMsg });
    return {
      status: 400,
      body: {
        ok: false,
        text: '',
        provider: isValidAgentProvider(req.provider) ? req.provider : 'gemini',
        model: req.model?.trim() || DEFAULT_GEMINI_MODEL,
        steps: [],
        chartActions: [],
        pendingActions: [],
        durationMs: 0,
        code: 'BAD_REQUEST',
        message: errMsg,
      },
    };
  }

  // 1. Enforce per-user daily token quota before any provider or tool work
  let currentQuota: AgentQuotaSummary | undefined;
  if (userId && !options.skipQuotaCheck) {
    try {
      currentQuota = await assertUserWithinQuota(userId, db);
    } catch (err) {
      if (err instanceof AgentQuotaExceededError) {
        emit({ type: 'quota', quota: err.quota });
        emit({ type: 'error', code: err.code, message: err.message });
        return {
          status: 429,
          body: {
            ok: false,
            text: '',
            provider: isValidAgentProvider(req.provider) ? req.provider : 'gemini',
            model: req.model?.trim() || DEFAULT_GEMINI_MODEL,
            steps: [],
            chartActions: [],
            pendingActions: [],
            quota: err.quota,
            durationMs: Date.now() - startedAt,
            code: err.code,
            message: err.message,
          },
        };
      }
      throw err;
    }
  }

  if (signal?.aborted) {
    emit({ type: 'error', code: 'ABORTED', message: 'Agent run cancelled.' });
    return {
      status: 499,
      body: {
        ok: false,
        text: '',
        provider: isValidAgentProvider(req.provider) ? req.provider : 'gemini',
        model: req.model?.trim() || DEFAULT_GEMINI_MODEL,
        steps: [],
        chartActions: [],
        pendingActions: [],
        durationMs: Date.now() - startedAt,
        code: 'ABORTED',
        message: 'Agent run cancelled.',
      },
    };
  }

  // 2. Resolve ordered candidate providers for automatic failover
  const { primaryRequested, candidates } = await resolveCandidateProviders({
    userId,
    requestedProvider: req.provider,
    requestedModel: req.model,
    db,
  });

  const configuredCandidates = candidates.filter((c) => c.configured);
  if (configuredCandidates.length === 0) {
    const primary = candidates[0];
    const msg =
      primaryRequested === 'opencode'
        ? 'OpenCode server URL is not configured. Open AI Providers & OpenCode to add your HTTPS OpenCode server.'
        : `No API key configured for ${primaryRequested.toUpperCase()} (or any fallback provider). Open AI Providers & Keys to add your key.`;
    emit({ type: 'error', code: 'MISSING_CREDENTIALS', message: msg });
    return {
      status: 400,
      body: {
        ok: false,
        text: '',
        provider: primaryRequested,
        model: primary?.model ?? req.model?.trim() ?? DEFAULT_GEMINI_MODEL,
        steps: [],
        chartActions: [],
        pendingActions: [],
        durationMs: Date.now() - startedAt,
        code: 'MISSING_CREDENTIALS',
        message: msg,
      },
    };
  }

  // Track active terminal context across chained tool calls
  let currentSymbol = (req.chartContext?.symbol || 'AAPL').trim().toUpperCase();
  let currentTimeframe: Timeframe = isValidTimeframe(req.chartContext?.timeframe)
    ? req.chartContext.timeframe
    : '1D';
  let activeLoadedStrategy = req.loadedStrategy ?? null;

  // 3. Ensure persisted agent session exists BEFORE tool execution so agentAuditLogs FK is always valid
  let sessionId = req.sessionId?.trim() || crypto.randomUUID();
  const userMessageRecord: AgentSessionMessage = {
    id: `u-${crypto.randomUUID().slice(0, 12)}`,
    role: 'user',
    text: prompt,
    provider: configuredCandidates[0].provider,
    createdAt: new Date().toISOString(),
  };

  if (userId) {
    try {
      const ensured = await upsertAgentSession(
        userId,
        {
          sessionId: req.sessionId,
          title: req.title,
          symbol: currentSymbol,
          timeframe: currentTimeframe,
          providerId: configuredCandidates[0].provider,
          appendMessages: [userMessageRecord],
          promptForTitle: prompt,
        },
        db,
      );
      sessionId = ensured.id;
    } catch (err) {
      if (err instanceof AgentServiceError) {
        emit({ type: 'error', code: err.code, message: err.message });
        return {
          status: err.statusCode,
          body: {
            ok: false,
            text: '',
            provider: primaryRequested,
            model: configuredCandidates[0].model,
            steps: [],
            chartActions: [],
            pendingActions: [],
            durationMs: Date.now() - startedAt,
            code: err.code,
            message: err.message,
          },
        };
      }
      throw err;
    }
  }

  const steps: AgentToolStep[] = [];
  const chartActions: AIChartAction[] = [];
  const pendingActions: PendingAgentAction[] = [];
  const failovers: AgentFailoverRecord[] = [];
  let totalTokensIn = 0;
  let totalTokensOut = 0;
  let totalEstimatedCostUsd = 0;
  let activeProvider: AgentProviderId = configuredCandidates[0].provider;
  let activeModel = configuredCandidates[0].model;

  // If the explicitly requested primary was unconfigured, emit failover immediately to the first configured fallback
  const firstCandidate = candidates[0];
  if (firstCandidate && !firstCandidate.configured && configuredCandidates.length > 0) {
    const next = configuredCandidates[0];
    const reason = firstCandidate.disabled
      ? `Provider ${firstCandidate.provider} is disabled`
      : `Provider ${firstCandidate.provider} is not configured`;
    failovers.push({ fromProvider: firstCandidate.provider, toProvider: next.provider, reason });
    if (userId) {
      await recordAgentAuditLog(
        {
          sessionId,
          userId,
          providerId: firstCandidate.provider,
          model: firstCandidate.model,
          toolName: 'provider_failover',
          argsSummary: {
            fromProvider: firstCandidate.provider,
            toProvider: next.provider,
            reason,
          },
          resultStatus: 'failover_unconfigured',
          requiresConfirmation: false,
          confirmedByUser: false,
          latencyMs: 0,
        },
        db,
      );
    }
    emit({
      type: 'failover',
      fromProvider: firstCandidate.provider,
      toProvider: next.provider,
      reason,
    });
  }

  const barsCache = new Map<string, OHLCVBar[]>();
  const getBars = async (sym: string, tf: Timeframe, limit = 300): Promise<OHLCVBar[]> => {
    const key = `${sym.toUpperCase()}:${tf}:${limit}`;
    const hit = barsCache.get(key);
    if (hit) return hit;
    if (limit > 500) {
      const res = await getUltraOHLCVBars({
        symbol: sym.toUpperCase(),
        timeframe: tf,
        limit: Math.min(15_000, Math.max(200, limit)),
      });
      barsCache.set(key, res.bars);
      return res.bars;
    }
    const res = await getOHLCVBars({ symbol: sym.toUpperCase(), timeframe: tf, limit });
    barsCache.set(key, res.bars);
    return res.bars;
  };

  if (req.chartContext?.recentBars && req.chartContext.recentBars.length >= 20) {
    barsCache.set(`${currentSymbol}:${currentTimeframe}:client`, req.chartContext.recentBars);
  }

  async function resolveReferencePrice(
    sym: string,
    explicitPrice?: unknown,
  ): Promise<number | null> {
    const explicit = Number(explicitPrice);
    if (Number.isFinite(explicit) && explicit > 0) return explicit;

    try {
      const quote = await cacheBus.getJson<CanonicalTick>(`${QUOTE_CACHE_PREFIX}${sym}`);
      if (quote && Number.isFinite(quote.price) && quote.price > 0) {
        return quote.price;
      }
    } catch {
      // Ignore cache miss
    }

    if (sym === currentSymbol) {
      const lastClose = req.chartContext?.lastBar?.close;
      if (typeof lastClose === 'number' && Number.isFinite(lastClose) && lastClose > 0) {
        return lastClose;
      }
      const recent = req.chartContext?.recentBars;
      if (Array.isArray(recent) && recent.length > 0) {
        const c = recent[recent.length - 1]?.close;
        if (typeof c === 'number' && Number.isFinite(c) && c > 0) return c;
      }
    }

    try {
      const bars = await getBars(sym, currentTimeframe, 50);
      const c = bars[bars.length - 1]?.close;
      if (typeof c === 'number' && Number.isFinite(c) && c > 0) return c;
    } catch {
      // Truthful feed may be unavailable — never fabricate a price
    }
    return null;
  }

  async function stageMutatingAction(params: {
    toolName: string;
    kind: PendingAgentAction['kind'];
    symbol: string;
    summary: string;
    riskNote?: string;
    payload: Record<string, unknown>;
  }): Promise<{
    response: Record<string, unknown>;
    summary: string;
    ok: boolean;
    alreadyAuditLogged: boolean;
  }> {
    if (!userId) {
      return {
        ok: false,
        alreadyAuditLogged: false,
        summary: 'Authentication required to stage trading actions.',
        response: { ok: false, error: 'Authentication required to stage trading actions.' },
      };
    }

    const action = await createPendingAction(
      {
        userId,
        sessionId,
        providerId: activeProvider,
        model: activeModel,
        toolName: params.toolName,
        kind: params.kind,
        symbol: params.symbol,
        summary: params.summary,
        riskNote: params.riskNote,
        payload: params.payload,
      },
      { db, cacheBus },
    );

    pendingActions.push(action);
    emit({ type: 'confirmation_required', action });

    return {
      ok: true,
      alreadyAuditLogged: true,
      summary: `Awaiting user confirmation: ${action.summary}`,
      response: {
        ok: true,
        requiresConfirmation: true,
        status: 'pending_confirmation',
        pendingActionId: action.id,
        action,
        message:
          'Action staged for explicit human confirmation. No order or bot has been executed yet. Ask the user to review and click Confirm & Execute or Reject.',
      },
    };
  }

  async function executeTool(
    rawName: string,
    rawArgs: Record<string, unknown>,
  ): Promise<{
    response: Record<string, unknown>;
    summary: string;
    ok: boolean;
    alreadyAuditLogged?: boolean;
  }> {
    throwIfAborted(signal);
    const name = rawName.trim();

    try {
      // -----------------------------------------------------------------------
      // Read-only Market Telemetry & Analysis Tools
      // -----------------------------------------------------------------------
      if (name === 'get_market_analysis') {
        const sym = String(rawArgs.symbol || currentSymbol).trim().toUpperCase();
        const tfRaw = String(rawArgs.timeframe || currentTimeframe);
        const tf: Timeframe = isValidTimeframe(tfRaw) ? tfRaw : currentTimeframe;
        const bars = await getBars(sym, tf, 300);
        if (bars.length === 0) {
          return {
            ok: false,
            summary: `No market bars available for ${sym} (${tf})`,
            response: { ok: false, error: `Market data unavailable for ${sym} (${tf}).` },
          };
        }
        const telemetry = computeMarketTelemetry(sym, tf, bars);
        return {
          ok: true,
          summary: `${sym} ${tf} · $${telemetry.close} · ${telemetry.regime} (Bias ${telemetry.biasScore > 0 ? '+' : ''}${telemetry.biasScore})`,
          response: { telemetry },
        };
      }

      if (name === 'scan_watchlist') {
        const tfRaw = String(rawArgs.timeframe || currentTimeframe);
        const tf: Timeframe = isValidTimeframe(tfRaw) ? tfRaw : currentTimeframe;
        const requested = Array.isArray(rawArgs.symbols)
          ? rawArgs.symbols.map((s) => String(s).trim().toUpperCase()).filter(Boolean)
          : [];
        const fallbackList =
          req.watchlistSymbols && req.watchlistSymbols.length > 0
            ? req.watchlistSymbols
            : ['AAPL', 'NVDA', 'TSLA', 'MSFT', 'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'SPY', 'EURUSD'];
        const symbols = (requested.length > 0 ? requested : fallbackList).slice(0, 10);

        const rows = (
          await Promise.all(
            symbols.map(async (sym) => {
              try {
                const bars = await getBars(sym, tf, 220);
                if (bars.length < 2) return null;
                const tel = computeMarketTelemetry(sym, tf, bars);
                return buildWatchlistScanRow(tel);
              } catch {
                return null;
              }
            }),
          )
        ).filter((r): r is ReturnType<typeof buildWatchlistScanRow> => r !== null);

        rows.sort((a, b) => Math.abs(b.biasScore) - Math.abs(a.biasScore));
        const top = rows[0];
        return {
          ok: true,
          summary: `Scanned ${rows.length} symbols (${tf}) · Top: ${top?.symbol ?? 'N/A'} (${top?.setupLabel ?? ''})`,
          response: { timeframe: tf, count: rows.length, rankedSetups: rows },
        };
      }

      if (name === 'compile_and_backtest_strategy') {
        const description = String(rawArgs.description || '').trim();
        const sym = String(rawArgs.symbol || currentSymbol).trim().toUpperCase();
        const tfRaw = String(rawArgs.timeframe || currentTimeframe);
        const tf: Timeframe = isValidTimeframe(tfRaw) ? tfRaw : currentTimeframe;
        const historyLimit = Math.min(15_000, Math.max(250, Number(rawArgs.historyLimit) || 1500));

        const draftRes = await generateMasterPromptDraft({
          description,
          symbol: sym,
          timeframe: tf,
          provider: 'deterministic',
          applyStrictFixes: true,
        });
        const spec = { ...draftRes.draft.compiledSpec, symbol: sym, timeframe: tf };
        const approvedDraft = { ...draftRes.draft, compiledSpec: spec, approved: true };
        const auditIssues = auditStrategyDescriptionAndSpec(description, spec);
        const critical = auditIssues.filter((i) => i.severity === 'critical');
        if (critical.length > 0) {
          return {
            ok: false,
            summary: `Blocked by zero-lookahead audit: ${critical[0].rule}`,
            response: { ok: false, auditIssues },
          };
        }

        const bars = await getBars(sym, tf, historyLimit);
        const report = runStrategyBacktest(bars, spec);
        const transportReport = {
          ...report,
          equityCurve:
            report.equityCurve.length > 1000
              ? report.equityCurve.filter(
                  (_pt, i) =>
                    i === 0 ||
                    i === report.equityCurve.length - 1 ||
                    i % Math.ceil(report.equityCurve.length / 900) === 0,
                )
              : report.equityCurve,
        };

        activeLoadedStrategy = {
          spec,
          masterPrompt: approvedDraft.masterPrompt,
          loadedAt: new Date().toISOString(),
        };

        if (sym !== currentSymbol) {
          currentSymbol = sym;
          chartActions.push({
            type: 'switch_symbol',
            label: `Switch to ${sym}`,
            payload: { symbol: sym },
          });
        }
        if (tf !== currentTimeframe) {
          currentTimeframe = tf;
          chartActions.push({
            type: 'set_timeframe',
            label: `Timeframe ${tf}`,
            payload: { timeframe: tf },
          });
        }
        chartActions.push({
          type: 'load_strategy_and_backtest',
          label: `Load ${spec.name} (${report.all.totalTrades} trades)`,
          payload: {
            draft: approvedDraft,
            report: transportReport,
          },
        });

        return {
          ok: true,
          summary: `${spec.name}: ${report.all.netProfitPercent >= 0 ? '+' : ''}${report.all.netProfitPercent}% · WR ${report.all.percentProfitable}% · PF ${report.all.profitFactor} · ${report.all.totalTrades} trades`,
          response: {
            ok: true,
            strategyName: spec.name,
            symbol: sym,
            timeframe: tf,
            barCount: report.barCount,
            summary: {
              totalTrades: report.all.totalTrades,
              winRatePct: report.all.percentProfitable,
              netProfitUsd: report.all.netProfit,
              netProfitPct: report.all.netProfitPercent,
              buyAndHoldPct: report.buyHoldReturnPercent,
              profitFactor: report.all.profitFactor,
              maxDrawdownPct: report.maxDrawdownPercent,
              sharpeRatio: report.sharpeRatio,
              sortinoRatio: report.sortinoRatio,
              avgTradeUsd: report.all.avgTrade,
              grade: report.scorecard?.grade,
              score: report.scorecard?.score,
              walkForwardVerdict: report.walkForward?.verdict,
              monteCarloMedianPct: report.monteCarlo?.medianReturnPct,
              monteCarloP95DdPct: report.monteCarlo?.p95MaxDrawdownPct,
            },
            risk: spec.risk,
            recentTrades: report.trades.slice(-5).map((t) => ({
              tradeNumber: t.tradeNumber,
              side: t.side,
              entryPrice: t.entryPrice,
              exitPrice: t.exitPrice,
              netProfitPct: t.netProfitPercent,
              exitReason: t.exitReason,
              barsHeld: t.barsHeld,
            })),
            auditWarnings: auditIssues.map((i) => `${i.severity}: ${i.explanation}`),
          },
        };
      }

      if (name === 'optimize_strategy_parameters') {
        const sym = String(rawArgs.symbol || activeLoadedStrategy?.spec.symbol || currentSymbol)
          .trim()
          .toUpperCase();
        const tfRaw = String(
          rawArgs.timeframe || activeLoadedStrategy?.spec.timeframe || currentTimeframe,
        );
        const tf: Timeframe = isValidTimeframe(tfRaw) ? tfRaw : currentTimeframe;
        const metricRaw = String(rawArgs.metric || 'sharpeRatio');
        const metric = (
          ['sharpeRatio', 'profitFactor', 'netProfitPercent', 'maxDrawdownPercent'].includes(
            metricRaw,
          )
            ? metricRaw
            : 'sharpeRatio'
        ) as 'sharpeRatio' | 'profitFactor' | 'netProfitPercent' | 'maxDrawdownPercent';

        let spec = activeLoadedStrategy?.spec;
        if (typeof rawArgs.description === 'string' && rawArgs.description.trim()) {
          const compiled = await generateMasterPromptDraft({
            description: rawArgs.description.trim(),
            symbol: sym,
            timeframe: tf,
            provider: 'deterministic',
            applyStrictFixes: true,
          });
          spec = compiled.draft.compiledSpec;
        }
        if (!spec) {
          const compiled = await generateMasterPromptDraft({
            description:
              'Buy when EMA 9 crosses above EMA 21 and RSI 14 > 50, exit when EMA 9 crosses below EMA 21, stop loss 2%, take profit 5%',
            symbol: sym,
            timeframe: tf,
            provider: 'deterministic',
            applyStrictFixes: true,
          });
          spec = compiled.draft.compiledSpec;
        }

        const bars = await getBars(sym, tf, 1500);
        const sweep = runParameterSweep(bars, { ...spec, symbol: sym, timeframe: tf }, metric);
        const topResults = sweep.results.slice(0, 5);
        return {
          ok: true,
          summary: `Swept ${sweep.results.length} configs · Best ${metric}: ${topResults[0]?.label ?? 'N/A'}`,
          response: {
            ok: true,
            symbol: sym,
            timeframe: tf,
            metric,
            totalCombinations: sweep.results.length,
            bestParams: topResults,
          },
        };
      }

      if (name === 'control_chart') {
        const applied: string[] = [];
        if (typeof rawArgs.switchSymbol === 'string' && rawArgs.switchSymbol.trim()) {
          const nextSym = rawArgs.switchSymbol.trim().toUpperCase();
          currentSymbol = nextSym;
          chartActions.push({
            type: 'switch_symbol',
            label: `Symbol ${nextSym}`,
            payload: { symbol: nextSym },
          });
          applied.push(`symbol=${nextSym}`);
        }
        if (typeof rawArgs.setTimeframe === 'string' && isValidTimeframe(rawArgs.setTimeframe)) {
          currentTimeframe = rawArgs.setTimeframe;
          chartActions.push({
            type: 'set_timeframe',
            label: `TF ${rawArgs.setTimeframe}`,
            payload: { timeframe: rawArgs.setTimeframe },
          });
          applied.push(`tf=${rawArgs.setTimeframe}`);
        }
        if (typeof rawArgs.chartStyle === 'string') {
          const allowed = new Set(['candles', 'hollow_candles', 'bars', 'line', 'area']);
          if (allowed.has(rawArgs.chartStyle)) {
            chartActions.push({
              type: 'set_chart_style',
              label: `Style ${rawArgs.chartStyle}`,
              payload: { style: rawArgs.chartStyle },
            });
            applied.push(`style=${rawArgs.chartStyle}`);
          }
        }
        if (rawArgs.clearDrawings === true) {
          chartActions.push({
            type: 'clear_drawings',
            label: 'Clear Drawings',
            payload: {},
          });
          applied.push('cleared_drawings');
        }
        if (Array.isArray(rawArgs.addIndicators)) {
          for (const ind of rawArgs.addIndicators) {
            if (!ind || typeof ind !== 'object') continue;
            const obj = ind as Record<string, unknown>;
            const t = String(obj.type || '').toLowerCase();
            if (!VALID_INDICATORS.has(t)) continue;
            const period =
              typeof obj.period === 'number' && obj.period > 0 ? Math.round(obj.period) : undefined;
            chartActions.push({
              type: 'add_indicator',
              label: `Add ${t.toUpperCase()}${period ? `(${period})` : ''}`,
              payload: {
                indicatorType: t as IndicatorType,
                ...(period ? { period } : {}),
                ...(typeof obj.color === 'string' ? { color: obj.color } : {}),
              },
            });
            applied.push(`+${t}${period ? `(${period})` : ''}`);
          }
        }
        if (typeof rawArgs.removeIndicatorType === 'string' && rawArgs.removeIndicatorType.trim()) {
          const rem = rawArgs.removeIndicatorType.trim().toLowerCase();
          chartActions.push({
            type: 'remove_indicator',
            label: `Remove ${rem.toUpperCase()}`,
            payload: { indicatorType: rem },
          });
          applied.push(`-${rem}`);
        }
        if (
          typeof rawArgs.showSmc === 'boolean' ||
          typeof rawArgs.showVolumeProfile === 'boolean' ||
          typeof rawArgs.showSessions === 'boolean'
        ) {
          const overlayPayload: Record<string, unknown> = {};
          if (typeof rawArgs.showSmc === 'boolean') {
            overlayPayload.showSmcOverlay = rawArgs.showSmc;
            applied.push(`smc=${rawArgs.showSmc}`);
          }
          if (typeof rawArgs.showVolumeProfile === 'boolean') {
            overlayPayload.showVolumeProfile = rawArgs.showVolumeProfile;
            applied.push(`vp=${rawArgs.showVolumeProfile}`);
          }
          if (typeof rawArgs.showSessions === 'boolean') {
            overlayPayload.showSessionsOverlay = rawArgs.showSessions;
            applied.push(`sessions=${rawArgs.showSessions}`);
          }
          chartActions.push({
            type: 'set_overlay_state',
            label: `Overlays (${applied.filter((s) => s.includes('=')).join(', ')})`,
            payload: overlayPayload,
          });
        }
        if (rawArgs.startReplay === true) {
          chartActions.push({
            type: 'start_replay',
            label: 'Start Bar Replay',
            payload: {},
          });
          applied.push('replay=on');
        }
        return {
          ok: true,
          summary: applied.length > 0 ? applied.join(' · ') : 'Chart updated',
          response: { ok: true, symbol: currentSymbol, timeframe: currentTimeframe, applied },
        };
      }

      if (name === 'draw_chart_annotations') {
        const sym = String(rawArgs.symbol || currentSymbol).trim().toUpperCase();
        const tfRaw = String(rawArgs.timeframe || currentTimeframe);
        const tf: Timeframe = isValidTimeframe(tfRaw) ? tfRaw : currentTimeframe;
        const bars = await getBars(sym, tf, 260).catch(() => [] as OHLCVBar[]);
        const drawnSummary: string[] = [];

        if (rawArgs.autoSupportResistance === true && bars.length >= 10) {
          const zones = detectClusteredLevels(bars, 2, 3);
          for (const z of zones) {
            chartActions.push({
              type: 'draw_hline',
              label: `${z.kind === 'resistance' ? 'RES' : 'SUP'} ${z.price}`,
              payload: {
                price: z.price,
                color: z.kind === 'resistance' ? '#f23645' : '#089981',
                label: `${z.strength.toUpperCase()} ${z.kind === 'resistance' ? 'RES' : 'SUP'} ${z.price} (${z.touches}x)`,
              },
            });
          }
          drawnSummary.push(`${zones.length} clustered S/R levels`);
        }

        if (rawArgs.autoFibonacci === true && bars.length >= 10) {
          const win = bars.slice(-90);
          let minB = win[0];
          let maxB = win[0];
          for (const b of win) {
            if (b.low < minB.low) minB = b;
            if (b.high > maxB.high) maxB = b;
          }
          const up = minB.time <= maxB.time;
          chartActions.push({
            type: 'draw_fib',
            label: `Auto Fib ${sym}`,
            payload: up
              ? { t1: minB.time, p1: minB.low, t2: maxB.time, p2: maxB.high, color: '#f59e0b' }
              : { t1: maxB.time, p1: maxB.high, t2: minB.time, p2: minB.low, color: '#f59e0b' },
          });
          drawnSummary.push(`Swing Fib (${minB.low.toFixed(2)}–${maxB.high.toFixed(2)})`);
        }

        if (Array.isArray(rawArgs.horizontalLines)) {
          for (const line of rawArgs.horizontalLines) {
            if (!line || typeof line !== 'object') continue;
            const obj = line as Record<string, unknown>;
            const price = Number(obj.price);
            if (!Number.isFinite(price) || price <= 0) continue;
            const lbl =
              typeof obj.label === 'string' && obj.label.trim()
                ? obj.label.trim()
                : `Key ${price}`;
            chartActions.push({
              type: 'draw_hline',
              label: lbl,
              payload: {
                price,
                label: lbl,
                color: typeof obj.color === 'string' ? obj.color : '#2962ff',
              },
            });
            drawnSummary.push(lbl);
          }
        }

        let positionPlan: ReturnType<typeof computeTradePlanSizing> | null = null;
        if (rawArgs.positionSetup && typeof rawArgs.positionSetup === 'object') {
          const ps = rawArgs.positionSetup as Record<string, unknown>;
          const side = ps.side === 'short' ? 'short' : 'long';
          let accountEquity = 100_000;
          if (userId) {
            try {
              const snapshot = await getAccountSnapshot(userId, undefined, { db, cacheBus });
              accountEquity = snapshot.account.equity;
            } catch {
              accountEquity = 100_000;
            }
          }
          positionPlan = computeTradePlanSizing({
            side,
            entry: Number(ps.entry),
            stop: Number(ps.stop),
            target: Number(ps.target),
            accountSize: accountEquity,
            riskPct: typeof ps.riskPct === 'number' ? ps.riskPct : 1.0,
          });
          chartActions.push({
            type: 'draw_position',
            label: `${side.toUpperCase()} ${positionPlan.entry} (R:R ${positionPlan.riskRewardRatio}:1)`,
            payload: {
              side,
              entry: positionPlan.entry,
              stop: positionPlan.stop,
              target: positionPlan.target,
              accountSize: accountEquity,
              riskPct: typeof ps.riskPct === 'number' ? ps.riskPct : 1.0,
              label: typeof ps.label === 'string' ? ps.label : undefined,
            },
          });
          drawnSummary.push(
            `${side.toUpperCase()} Position @ ${positionPlan.entry} (SL ${positionPlan.stop} / TP ${positionPlan.target}, ${positionPlan.riskRewardRatio}R)`,
          );
        }

        return {
          ok: true,
          summary: drawnSummary.join(' · ') || 'No annotations plotted',
          response: { ok: true, symbol: sym, drawn: drawnSummary, positionPlan },
        };
      }

      // -----------------------------------------------------------------------
      // Read-Only Real PostgreSQL Execution Account Inspection
      // -----------------------------------------------------------------------
      if (
        name === 'get_account_snapshot' ||
        (name === 'paper_trade_action' && String(rawArgs.action || 'get_state') === 'get_state')
      ) {
        if (!userId) {
          return {
            ok: false,
            summary: 'Authentication required to read account state',
            response: { ok: false, error: 'Authentication required to read account state.' },
          };
        }
        const accountId =
          typeof rawArgs.accountId === 'string' && rawArgs.accountId.trim()
            ? rawArgs.accountId.trim()
            : undefined;
        const snapshot = await getAccountSnapshot(userId, accountId, { db, cacheBus });
        const openOrders = snapshot.orders.filter(
          (o) => o.status === 'pending' || o.status === 'open' || o.status === 'partially_filled',
        );
        return {
          ok: true,
          summary: `Equity $${snapshot.account.equity.toLocaleString()} · Cash $${snapshot.account.cashBalance.toLocaleString()} · ${snapshot.positions.length} pos · ${openOrders.length} working orders · ${snapshot.bots.length} bots`,
          response: {
            ok: true,
            account: snapshot.account,
            positions: snapshot.positions,
            openOrders,
            bots: snapshot.bots,
          },
        };
      }

      // -----------------------------------------------------------------------
      // MUTATING TOOLS — STRICT HUMAN-IN-THE-LOOP CONFIRMATION GATE
      // NEVER mutate orders / positions / bots directly!
      // -----------------------------------------------------------------------
      if (
        name === 'place_order' ||
        name === 'place_paper_trade' ||
        name === 'modify_order' ||
        (name === 'paper_trade_action' &&
          (String(rawArgs.action) === 'place_order' ||
            String(rawArgs.action) === 'close_position'))
      ) {
        const isClose = name === 'paper_trade_action' && String(rawArgs.action) === 'close_position';
        const isModify = name === 'modify_order';
        const modifyOrderId =
          isModify && typeof rawArgs.orderId === 'string' ? rawArgs.orderId.trim() : undefined;

        let symRaw = String(rawArgs.symbol || currentSymbol).trim().toUpperCase();
        let side: 'buy' | 'sell' =
          String(rawArgs.side || '').toLowerCase() === 'sell' ||
          String(rawArgs.side || '').toLowerCase() === 'short'
            ? 'sell'
            : 'buy';
        let qty = Number(rawArgs.qty);
        let orderType: 'market' | 'limit' | 'stop' | 'stop_limit' =
          rawArgs.orderType === 'limit' ||
          rawArgs.orderType === 'stop' ||
          rawArgs.orderType === 'stop_limit'
            ? rawArgs.orderType
            : 'market';

        let accountSnapshot = userId
          ? await getAccountSnapshot(userId, undefined, { db, cacheBus }).catch(() => null)
          : null;

        if (isModify && modifyOrderId && accountSnapshot) {
          const existing = accountSnapshot.orders.find((o) => o.id === modifyOrderId);
          if (existing) {
            if (!rawArgs.symbol) symRaw = existing.symbol;
            if (!rawArgs.side) side = existing.side;
            if (!Number.isFinite(qty) || qty <= 0) qty = existing.qty;
            if (!rawArgs.orderType) orderType = existing.orderType;
          }
        }

        const sym = canonicalExecutionSymbol(symRaw);

        if (isClose) {
          const pos = accountSnapshot?.positions.find((p) => p.symbol === sym);
          if (!pos) {
            return {
              ok: false,
              summary: `No open position found for ${sym}`,
              response: { ok: false, error: `No open position found for ${sym}.` },
            };
          }
          side = pos.side === 'long' ? 'sell' : 'buy';
          qty = pos.qty;
          orderType = 'market';
        }

        const refPrice = await resolveReferencePrice(
          sym,
          rawArgs.referencePrice ?? rawArgs.limitPrice ?? rawArgs.stopPrice,
        );

        if (!Number.isFinite(qty) || qty <= 0) {
          const notionalUsd = Number(rawArgs.notionalUsd) || 5_000;
          if (!refPrice || refPrice <= 0) {
            return {
              ok: false,
              summary: `Cannot size ${sym} order: live price unavailable and qty omitted`,
              response: {
                ok: false,
                error: `Cannot derive qty from notionalUsd ($${notionalUsd}) because no live or reference price is available for ${sym}. Specify qty explicitly.`,
              },
            };
          }
          qty = Math.round((notionalUsd / refPrice) * 10_000) / 10_000;
        }

        const limitPrice =
          typeof rawArgs.limitPrice === 'number' && Number.isFinite(rawArgs.limitPrice) && rawArgs.limitPrice > 0
            ? rawArgs.limitPrice
            : undefined;
        const stopPrice =
          typeof rawArgs.stopPrice === 'number' && Number.isFinite(rawArgs.stopPrice) && rawArgs.stopPrice > 0
            ? rawArgs.stopPrice
            : undefined;

        let stopLoss =
          typeof rawArgs.stopLoss === 'number' && Number.isFinite(rawArgs.stopLoss) && rawArgs.stopLoss > 0
            ? rawArgs.stopLoss
            : undefined;
        let takeProfit =
          typeof rawArgs.takeProfit === 'number' && Number.isFinite(rawArgs.takeProfit) && rawArgs.takeProfit > 0
            ? rawArgs.takeProfit
            : undefined;

        const basePx = limitPrice ?? stopPrice ?? refPrice;
        if (stopLoss === undefined && typeof rawArgs.stopLossPct === 'number' && rawArgs.stopLossPct > 0 && basePx) {
          stopLoss =
            Math.round(
              (side === 'buy'
                ? basePx * (1 - rawArgs.stopLossPct / 100)
                : basePx * (1 + rawArgs.stopLossPct / 100)) * 10_000,
            ) / 10_000;
        }
        if (takeProfit === undefined && typeof rawArgs.takeProfitPct === 'number' && rawArgs.takeProfitPct > 0 && basePx) {
          takeProfit =
            Math.round(
              (side === 'buy'
                ? basePx * (1 + rawArgs.takeProfitPct / 100)
                : basePx * (1 - rawArgs.takeProfitPct / 100)) * 10_000,
            ) / 10_000;
        }

        const estNotional = basePx ? Math.round(qty * basePx * 100) / 100 : null;
        const equity = accountSnapshot?.account.equity ?? 0;
        const pctOfEquity =
          estNotional && equity > 0 ? Math.round((estNotional / equity) * 1000) / 10 : null;
        const modeLabel = accountSnapshot?.account.mode === 'live' ? 'LIVE BROKER' : 'PAPER';

        const priceDesc =
          orderType === 'limit' && limitPrice
            ? `LIMIT @ $${limitPrice}`
            : orderType === 'stop' && stopPrice
              ? `STOP @ $${stopPrice}`
              : orderType === 'stop_limit' && stopPrice && limitPrice
                ? `STOP-LIMIT ${stopPrice}/${limitPrice}`
                : basePx
                  ? `MARKET (~$${basePx})`
                  : 'MARKET';

        const bracketParts: string[] = [];
        if (stopLoss) bracketParts.push(`SL $${stopLoss}`);
        if (takeProfit) bracketParts.push(`TP $${takeProfit}`);

        const actionPrefix = isModify
          ? `Modify Order ${modifyOrderId?.slice(0, 8)} → `
          : isClose
            ? 'Close Position: '
            : '';

        const summary = `${actionPrefix}${side.toUpperCase()} ${qty} ${sym} ${priceDesc}${
          bracketParts.length > 0 ? ` (${bracketParts.join(' / ')})` : ''
        }`;

        const riskParts = [`Account mode: ${modeLabel}`];
        if (estNotional !== null) {
          riskParts.push(
            `Est. notional $${estNotional.toLocaleString()}${pctOfEquity !== null ? ` (${pctOfEquity}% of equity)` : ''}`,
          );
        }
        if (accountSnapshot?.account.killSwitchEngaged) {
          riskParts.push('WARNING: Account Kill Switch is currently engaged');
        }
        if (typeof rawArgs.note === 'string' && rawArgs.note.trim()) {
          riskParts.push(`Note: ${rawArgs.note.trim().slice(0, 160)}`);
        }

        return stageMutatingAction({
          toolName: name,
          kind: 'order_submit',
          symbol: sym,
          summary,
          riskNote: riskParts.join(' · '),
          payload: {
            ...(modifyOrderId ? { modifyOrderId } : {}),
            symbol: sym,
            side,
            orderType,
            qty,
            ...(limitPrice !== undefined ? { limitPrice } : {}),
            ...(stopPrice !== undefined ? { stopPrice } : {}),
            ...(stopLoss !== undefined ? { stopLoss } : {}),
            ...(takeProfit !== undefined ? { takeProfit } : {}),
            ...(refPrice !== null ? { referencePrice: refPrice } : {}),
            ...(typeof rawArgs.note === 'string' && rawArgs.note.trim()
              ? { note: rawArgs.note.trim().slice(0, 240) }
              : {}),
          },
        });
      }

      if (
        name === 'cancel_order' ||
        (name === 'paper_trade_action' && String(rawArgs.action) === 'cancel_order')
      ) {
        const orderId = typeof rawArgs.orderId === 'string' ? rawArgs.orderId.trim() : '';
        if (!orderId) {
          return {
            ok: false,
            summary: 'orderId is required to stage order cancellation',
            response: { ok: false, error: 'orderId is required.' },
          };
        }

        let sym = String(rawArgs.symbol || currentSymbol).trim().toUpperCase();
        let detail = `Order ${orderId.slice(0, 12)}`;
        if (userId) {
          const snapshot = await getAccountSnapshot(userId, undefined, { db, cacheBus }).catch(
            () => null,
          );
          const match = snapshot?.orders.find((o) => o.id === orderId);
          if (match) {
            sym = match.symbol;
            detail = `${match.side.toUpperCase()} ${match.qty} ${match.symbol} ${match.orderType.toUpperCase()} (${match.status})`;
          }
        }

        const reason =
          typeof rawArgs.reason === 'string' && rawArgs.reason.trim()
            ? rawArgs.reason.trim().slice(0, 200)
            : 'Requested via AI Trading Agent';

        return stageMutatingAction({
          toolName: name,
          kind: 'order_cancel',
          symbol: sym,
          summary: `Cancel ${detail}`,
          riskNote: `Cancels working order ${orderId}. ${reason}`,
          payload: {
            orderId,
            symbol: sym,
            reason,
          },
        });
      }

      if (
        name === 'deploy_trading_bot' ||
        name === 'deploy_paper_bot' ||
        name === 'deploy_forward_bot'
      ) {
        const symRaw = String(rawArgs.symbol || activeLoadedStrategy?.spec.symbol || currentSymbol)
          .trim()
          .toUpperCase();
        const sym = canonicalExecutionSymbol(symRaw);
        const tfRaw = String(
          rawArgs.timeframe || activeLoadedStrategy?.spec.timeframe || currentTimeframe,
        );
        const tf: Timeframe = isValidTimeframe(tfRaw) ? tfRaw : currentTimeframe;

        let spec = activeLoadedStrategy?.spec;
        let masterPrompt = activeLoadedStrategy?.masterPrompt;

        if (typeof rawArgs.description === 'string' && rawArgs.description.trim()) {
          const compiled = await generateMasterPromptDraft({
            description: rawArgs.description.trim(),
            symbol: sym,
            timeframe: tf,
            provider: 'deterministic',
            applyStrictFixes: true,
          });
          spec = { ...compiled.draft.compiledSpec, symbol: sym, timeframe: tf };
          masterPrompt = compiled.draft.masterPrompt;
          const auditIssues = auditStrategyDescriptionAndSpec(rawArgs.description.trim(), spec);
          const critical = auditIssues.filter((i) => i.severity === 'critical');
          if (critical.length > 0) {
            return {
              ok: false,
              summary: `Bot deployment blocked by zero-lookahead audit: ${critical[0].rule}`,
              response: { ok: false, auditIssues },
            };
          }
          activeLoadedStrategy = {
            spec,
            masterPrompt,
            loadedAt: new Date().toISOString(),
          };
        }

        const botName =
          typeof rawArgs.name === 'string' && rawArgs.name.trim()
            ? rawArgs.name.trim().slice(0, 120)
            : spec
              ? `Agent Bot · ${spec.name}`
              : `Agent Bot · ${sym} ${tf}`;
        const botStatus = rawArgs.status === 'paused' ? 'paused' : 'running';

        const config: Record<string, unknown> = {
          ...(rawArgs.config && typeof rawArgs.config === 'object'
            ? (rawArgs.config as Record<string, unknown>)
            : {}),
          ...(spec ? { spec } : {}),
          ...(masterPrompt ? { approvedMasterPrompt: masterPrompt } : {}),
          origin: 'ai_agent_confirmed',
        };

        return stageMutatingAction({
          toolName: name,
          kind: 'bot_deploy',
          symbol: sym,
          summary: `Deploy 24/7 Bot "${botName}" on ${sym} (${tf}) [${botStatus}]`,
          riskNote:
            'Autonomous 24/7 bot evaluates persisted OHLCV bars under account pre-trade risk limits and stops immediately if Kill Switch is engaged.',
          payload: {
            name: botName,
            symbol: sym,
            timeframe: tf,
            status: botStatus,
            config,
          },
        });
      }

      // Block legacy unsafe account-level mutations from ever being invoked by AI
      if (name === 'paper_trade_action') {
        const action = String(rawArgs.action || '');
        return {
          ok: false,
          summary: `Blocked direct "${action}" mutation — must be performed manually by user`,
          response: {
            ok: false,
            requiresUserAction: true,
            error: `Account-level action "${action}" cannot be executed by the AI agent. Please use the Paper/Live Execution Desk directly.`,
          },
        };
      }

      if (name === 'create_price_alert') {
        const sym = String(rawArgs.symbol || currentSymbol).trim().toUpperCase();
        const condition = rawArgs.condition === 'below' ? 'below' : 'above';
        const targetPrice = Number(rawArgs.targetPrice);
        if (!Number.isFinite(targetPrice) || targetPrice <= 0) {
          return {
            ok: false,
            summary: 'Invalid target price',
            response: { ok: false, error: 'targetPrice must be a positive number' },
          };
        }
        const note = typeof rawArgs.note === 'string' ? rawArgs.note : `AI Agent Alert (${sym})`;
        chartActions.push({
          type: 'create_alert',
          label: `Alert ${sym} ${condition === 'above' ? '≥' : '≤'} ${targetPrice}`,
          payload: { symbol: sym, condition, targetPrice, note },
        });
        return {
          ok: true,
          summary: `Created alert: ${sym} ${condition === 'above' ? '≥' : '≤'} ${targetPrice}`,
          response: { ok: true, symbol: sym, condition, targetPrice, note },
        };
      }

      if (name === 'run_analytics_sql') {
        const sym = String(rawArgs.symbol || currentSymbol).trim().toUpperCase();
        const tfRaw = String(rawArgs.timeframe || currentTimeframe);
        const tf: Timeframe = isValidTimeframe(tfRaw) ? tfRaw : currentTimeframe;
        const mode = rawArgs.mode === 'anomalies' ? 'anomalies' : 'forecast';
        const horizon = Math.max(4, Math.min(30, Number(rawArgs.horizon) || 12));
        const sql =
          mode === 'anomalies'
            ? `SELECT * FROM AI.DETECT_ANOMALIES(TABLE market_analytics.ohlcv_bars, timestamp_col => 'bar_time', data_col => 'close', anomaly_prob_threshold => 0.92) WHERE symbol = '${sym}'`
            : `SELECT * FROM AI.FORECAST(TABLE market_analytics.ohlcv_bars, timestamp_col => 'bar_time', data_col => 'close', horizon => ${horizon}) WHERE symbol = '${sym}'`;
        const bars = await getBars(sym, tf, 300);
        const bqRes = executeBigQuerySandbox({ sql, symbol: sym, timeframe: tf }, bars);
        if (bqRes.chartOverlay) {
          chartActions.push({
            type: 'apply_bq_overlay',
            label: mode === 'anomalies' ? `Anomalies (${sym})` : `AI Forecast (${horizon} bars)`,
            payload: { overlay: bqRes.chartOverlay },
          });
        }
        return {
          ok: bqRes.ok,
          summary:
            mode === 'anomalies'
              ? `Flagged ${bqRes.chartOverlay?.anomalies?.length ?? 0} statistical anomalies on ${sym}`
              : `Projected ${bqRes.chartOverlay?.forecast?.points.length ?? 0}-bar forecast band on ${sym}`,
          response: {
            ok: bqRes.ok,
            queryType: bqRes.queryType,
            rowCount: bqRes.rows.length,
            sampleRows: bqRes.rows.slice(0, 6),
          },
        };
      }

      return {
        ok: false,
        summary: `Unknown tool: ${name}`,
        response: { ok: false, error: `Unknown tool "${name}"` },
      };
    } catch (err) {
      if (isAbortError(err, signal)) {
        throw new AgentAbortedError();
      }
      const msg = scrubProviderSecrets(err instanceof Error ? err.message : String(err));
      return {
        ok: false,
        summary: `Error: ${msg}`,
        response: { ok: false, error: msg },
      };
    }
  }

  async function runToolAndRecord(
    callName: string,
    callArgs: Record<string, unknown>,
  ): Promise<{ response: Record<string, unknown>; summary: string; ok: boolean }> {
    throwIfAborted(signal);
    const t0 = Date.now();
    const result = await executeTool(callName, callArgs);
    const durationMs = Math.max(1, Date.now() - t0);

    const step: AgentToolStep = {
      id: `step-${steps.length + 1}-${Date.now().toString(36)}`,
      tool: callName,
      label: callName.replace(/_/g, ' '),
      args: callArgs,
      resultSummary: result.summary,
      durationMs,
      status: result.ok ? 'ok' : 'error',
    };
    steps.push(step);
    emit({ type: 'step', step });

    // Record structured audit log for read-only / non-staged tools (staged mutating tools already logged via createPendingAction)
    if (userId && !result.alreadyAuditLogged) {
      await recordAgentAuditLog(
        {
          sessionId,
          userId,
          providerId: activeProvider,
          model: activeModel,
          toolName: callName,
          argsSummary: callArgs,
          resultStatus: result.ok ? 'ok' : 'error',
          requiresConfirmation: false,
          confirmedByUser: false,
          tokensIn: 0,
          tokensOut: 0,
          latencyMs: durationMs,
        },
        db,
      );
    }

    return result;
  }

  // Build initial conversation context
  const contextLines = [`Active Chart: ${currentSymbol} | Timeframe: ${currentTimeframe}`];
  if (req.chartContext?.lastBar) {
    const b = req.chartContext.lastBar;
    contextLines.push(`Latest Candle: O=${b.open} H=${b.high} L=${b.low} C=${b.close} V=${b.volume}`);
  }
  if (req.chartContext?.activeIndicators?.length) {
    contextLines.push(
      `Active Indicators: ${req.chartContext.activeIndicators
        .map((i) => `${i.name}(${Object.values(i.params).join(',')})`)
        .join(', ')}`,
    );
  }
  if (req.chartContext?.selectedRange) {
    const r = req.chartContext.selectedRange;
    contextLines.push(
      `Selected AI Chart Range: ${r.barCount} bars (${new Date(r.startTime * 1000).toISOString()} to ${new Date(r.endTime * 1000).toISOString()})`,
    );
  }
  if (activeLoadedStrategy) {
    contextLines.push(
      `Loaded Strategy: ${activeLoadedStrategy.spec.name} (${activeLoadedStrategy.spec.symbol} ${activeLoadedStrategy.spec.timeframe}, SL=${activeLoadedStrategy.spec.risk.stopLossPct}%, TP=${activeLoadedStrategy.spec.risk.takeProfitPct}%)`,
    );
  }
  if (req.activeBacktestReport) {
    const rep = req.activeBacktestReport;
    contextLines.push(
      `Active Backtest: ${rep.all.totalTrades} trades, WR=${rep.all.percentProfitable}%, Net=${rep.all.netProfitPercent}%, PF=${rep.all.profitFactor}, MaxDD=${rep.maxDrawdownPercent}%, Sharpe=${rep.sharpeRatio}`,
    );
  }
  if (req.watchlistSymbols?.length) {
    contextLines.push(`Watchlist Symbols: ${req.watchlistSymbols.join(', ')}`);
  }

  const userMessageWithContext = `[LIVE TERMINAL CONTEXT]\n${contextLines.join('\n')}\n\n[USER REQUEST]\n${prompt}`;

  const baseMessages: AgentTurnMessage[] = [];
  if (Array.isArray(req.history) && req.history.length > 0) {
    for (const turn of req.history.slice(-8)) {
      if (!turn || typeof turn.text !== 'string' || !turn.text.trim()) continue;
      baseMessages.push({
        role: turn.role === 'assistant' ? 'assistant' : 'user',
        text: turn.text.trim(),
      });
    }
  }
  baseMessages.push({ role: 'user', text: userMessageWithContext });

  const thinkingLevel = normalizeThinkingLevel(req.thinkingLevel);

  // 4. Execute agent loop across ordered configured candidates with automatic provider failover
  let lastError: ProviderCallError | null = null;
  let finalText = '';
  let succeeded = false;

  for (let candidateIdx = 0; candidateIdx < configuredCandidates.length; candidateIdx++) {
    const candidate = configuredCandidates[candidateIdx];
    activeProvider = candidate.provider;
    activeModel = candidate.model;

    if (signal?.aborted) {
      break;
    }

    emit({
      type: 'status',
      message: `Running ${candidate.provider} (${candidate.model}) on ${currentSymbol} (${currentTimeframe})`,
      provider: candidate.provider,
      model: candidate.model,
    });

    const messages: AgentTurnMessage[] = [...baseMessages];
    const providerStartAt = Date.now();

    try {
      // For OpenCode (non-function-calling remote server), ground with telemetry once
      if (candidate.provider === 'opencode' && !options.providerCaller) {
        const tel = await runToolAndRecord('get_market_analysis', {
          symbol: currentSymbol,
          timeframe: currentTimeframe,
        });
        messages.push({
          role: 'user',
          text: `[LIVE QUANT TELEMETRY]\n${JSON.stringify(tel.response)}`,
        });
      }

      for (let turn = 0; turn < MAX_AGENT_TURNS; turn++) {
        throwIfAborted(signal);
        const turnT0 = Date.now();
        let streamedThisTurn = false;

        const turnResult = await providerCaller({
          provider: candidate.provider,
          model: activeModel,
          config: candidate.config,
          systemInstruction: AGENT_SYSTEM_INSTRUCTION,
          messages,
          turn,
          allowTools: candidate.provider !== 'opencode',
          thinkingLevel,
          signal: signal ?? new AbortController().signal,
          dnsLookup: options.dnsLookup,
          onToken: (delta) => {
            if (!delta || signal?.aborted) return;
            streamedThisTurn = true;
            emit({ type: 'token', delta });
          },
        });

        throwIfAborted(signal);

        if (turnResult.modelUsed) {
          activeModel = turnResult.modelUsed;
        }

        const promptChars = messages.reduce(
          (acc, m) => acc + (m.role === 'tool_results' ? JSON.stringify(m.results).length : m.text.length),
          AGENT_SYSTEM_INSTRUCTION.length,
        );
        const turnTokensIn =
          typeof turnResult.tokensIn === 'number' && turnResult.tokensIn > 0
            ? Math.round(turnResult.tokensIn)
            : Math.max(1, Math.ceil(promptChars / 4));
        const turnTokensOut =
          typeof turnResult.tokensOut === 'number' && turnResult.tokensOut > 0
            ? Math.round(turnResult.tokensOut)
            : estimateTextTokens(
                turnResult.text || JSON.stringify(turnResult.toolCalls ?? []),
              );
        const turnCostUsd = estimateTokenCostUsd(
          candidate.provider,
          activeModel,
          turnTokensIn,
          turnTokensOut,
        );

        totalTokensIn += turnTokensIn;
        totalTokensOut += turnTokensOut;
        totalEstimatedCostUsd =
          Math.round((totalEstimatedCostUsd + turnCostUsd) * 1_000_000) / 1_000_000;

        if (userId) {
          await recordAgentAuditLog(
            {
              sessionId,
              userId,
              providerId: candidate.provider,
              model: activeModel,
              toolName: 'llm_turn',
              argsSummary: {
                turn,
                toolCallCount: turnResult.toolCalls.length,
                symbol: currentSymbol,
                timeframe: currentTimeframe,
              },
              resultStatus: 'ok',
              requiresConfirmation: false,
              confirmedByUser: false,
              tokensIn: turnTokensIn,
              tokensOut: turnTokensOut,
              latencyMs: Math.max(1, Date.now() - turnT0),
            },
            db,
          );
        }

        const calls = turnResult.toolCalls ?? [];
        if (calls.length === 0) {
          finalText = (turnResult.text || '').trim();
          if (finalText && !streamedThisTurn && !turnResult.streamedTokens) {
            emitTextAsTokens(finalText, onEvent, signal);
          }
          break;
        }

        messages.push({
          role: 'assistant',
          text: turnResult.text || '',
          toolCalls: calls,
          rawContent: turnResult.rawContent,
        });

        const toolResults: Array<{
          callId: string;
          name: string;
          ok: boolean;
          response: Record<string, unknown>;
        }> = [];

        for (const call of calls) {
          throwIfAborted(signal);
          const result = await runToolAndRecord(call.name, call.args);
          toolResults.push({
            callId: call.id,
            name: call.name,
            ok: result.ok,
            response: result.response,
          });
        }

        messages.push({ role: 'tool_results', results: toolResults });

        if (turn === MAX_AGENT_TURNS - 1) {
          throwIfAborted(signal);
          const wrapT0 = Date.now();
          let streamedWrap = false;
          const wrapRes = await providerCaller({
            provider: candidate.provider,
            model: activeModel,
            config: candidate.config,
            systemInstruction: AGENT_SYSTEM_INSTRUCTION,
            messages,
            turn: turn + 1,
            allowTools: false,
            thinkingLevel: 'LOW',
            signal: signal ?? new AbortController().signal,
            dnsLookup: options.dnsLookup,
            onToken: (delta) => {
              if (!delta || signal?.aborted) return;
              streamedWrap = true;
              emit({ type: 'token', delta });
            },
          });
          if (wrapRes.modelUsed) activeModel = wrapRes.modelUsed;
          const wrapIn =
            typeof wrapRes.tokensIn === 'number' && wrapRes.tokensIn > 0
              ? Math.round(wrapRes.tokensIn)
              : estimateTextTokens(prompt);
          const wrapOut =
            typeof wrapRes.tokensOut === 'number' && wrapRes.tokensOut > 0
              ? Math.round(wrapRes.tokensOut)
              : estimateTextTokens(wrapRes.text);
          const wrapCost = estimateTokenCostUsd(candidate.provider, activeModel, wrapIn, wrapOut);
          totalTokensIn += wrapIn;
          totalTokensOut += wrapOut;
          totalEstimatedCostUsd =
            Math.round((totalEstimatedCostUsd + wrapCost) * 1_000_000) / 1_000_000;

          if (userId) {
            await recordAgentAuditLog(
              {
                sessionId,
                userId,
                providerId: candidate.provider,
                model: activeModel,
                toolName: 'llm_turn_wrap',
                argsSummary: { turn: turn + 1 },
                resultStatus: 'ok',
                requiresConfirmation: false,
                confirmedByUser: false,
                tokensIn: wrapIn,
                tokensOut: wrapOut,
                latencyMs: Math.max(1, Date.now() - wrapT0),
              },
              db,
            );
          }

          finalText = (wrapRes.text || '').trim();
          if (finalText && !streamedWrap && !wrapRes.streamedTokens) {
            emitTextAsTokens(finalText, onEvent, signal);
          }
        }
      }

      if (!finalText && steps.length > 0) {
        finalText = `Completed ${steps.length} autonomous tool actions:\n${steps
          .map((s) => `• ${s.label}: ${s.resultSummary}`)
          .join('\n')}`;
        emitTextAsTokens(finalText, onEvent, signal);
      }

      succeeded = true;
      break;
    } catch (err) {
      if (isAbortError(err, signal)) {
        if (userId) {
          await recordAgentAuditLog(
            {
              sessionId,
              userId,
              providerId: candidate.provider,
              model: activeModel,
              toolName: 'agent_run',
              argsSummary: { aborted: true, completedSteps: steps.length },
              resultStatus: 'aborted',
              requiresConfirmation: false,
              confirmedByUser: false,
              tokensIn: 0,
              tokensOut: 0,
              latencyMs: Math.max(1, Date.now() - startedAt),
            },
            db,
          );
        }
        const cancelMsg = 'Agent run cancelled by client.';
        emit({ type: 'error', code: 'ABORTED', message: cancelMsg });
        return {
          status: 499,
          body: {
            ok: false,
            text: '',
            provider: candidate.provider,
            model: activeModel,
            sessionId,
            steps,
            chartActions,
            pendingActions,
            tokensIn: totalTokensIn,
            tokensOut: totalTokensOut,
            estimatedCostUsd: totalEstimatedCostUsd,
            failovers,
            durationMs: Date.now() - startedAt,
            code: 'ABORTED',
            message: cancelMsg,
          },
        };
      }

      const classified = classifyProviderException(
        err,
        candidate.provider,
        activeModel,
        candidate.config.apiKey,
        signal,
      );
      lastError = classified;

      const nextCandidate = configuredCandidates[candidateIdx + 1];
      if (classified.retryable && nextCandidate) {
        const reason = `${classified.code} (HTTP ${classified.status}): ${classified.message}`;
        failovers.push({
          fromProvider: candidate.provider,
          toProvider: nextCandidate.provider,
          reason,
        });
        if (userId) {
          await recordAgentAuditLog(
            {
              sessionId,
              userId,
              providerId: candidate.provider,
              model: activeModel,
              toolName: 'provider_failover',
              argsSummary: {
                fromProvider: candidate.provider,
                toProvider: nextCandidate.provider,
                status: classified.status,
                code: classified.code,
                reason: classified.message,
              },
              resultStatus: 'failover',
              requiresConfirmation: false,
              confirmedByUser: false,
              latencyMs: Math.max(1, Date.now() - providerStartAt),
              extraSecretsToRedact: candidate.config.apiKey ? [candidate.config.apiKey] : [],
            },
            db,
          );
        }
        emit({
          type: 'failover',
          fromProvider: candidate.provider,
          toProvider: nextCandidate.provider,
          reason,
        });
        continue;
      }

      // Non-retryable or exhausted all candidates
      if (userId) {
        await recordAgentAuditLog(
          {
            sessionId,
            userId,
            providerId: candidate.provider,
            model: activeModel,
            toolName: 'agent_run',
            argsSummary: {
              status: classified.status,
              code: classified.code,
              error: classified.message,
            },
            resultStatus: 'error',
            requiresConfirmation: false,
            confirmedByUser: false,
            latencyMs: Math.max(1, Date.now() - providerStartAt),
            extraSecretsToRedact: candidate.config.apiKey ? [candidate.config.apiKey] : [],
          },
          db,
        );
      }
      break;
    }
  }

  // Handle abort detected right at loop boundary
  if (!succeeded && signal?.aborted) {
    const cancelMsg = 'Agent run cancelled by client.';
    emit({ type: 'error', code: 'ABORTED', message: cancelMsg });
    return {
      status: 499,
      body: {
        ok: false,
        text: '',
        provider: activeProvider,
        model: activeModel,
        sessionId,
        steps,
        chartActions,
        pendingActions,
        tokensIn: totalTokensIn,
        tokensOut: totalTokensOut,
        estimatedCostUsd: totalEstimatedCostUsd,
        failovers,
        durationMs: Date.now() - startedAt,
        code: 'ABORTED',
        message: cancelMsg,
      },
    };
  }

  if (!succeeded) {
    // Graceful partial degradation if tools already ran before a final transient failure
    if (
      steps.length > 0 &&
      lastError &&
      (lastError.code === 'UNREACHABLE' || lastError.code === 'RATE_LIMITED')
    ) {
      const summaryLines = steps.map(
        (s) => `• **${s.label}** (${s.durationMs}ms): ${s.resultSummary}`,
      );
      finalText = `Executed ${steps.length} tool action${steps.length === 1 ? '' : 's'} on **${currentSymbol} (${currentTimeframe})**:\n${summaryLines.join('\n')}\n\n_Note: Tool actions completed, though the final narrative pass encountered transient provider demand._`;
      emitTextAsTokens(finalText, onEvent, signal);
    } else {
      const errStatus = lastError?.status ?? 502;
      const errCode = lastError?.code ?? 'UNREACHABLE';
      const errMsg = lastError?.message ?? 'All configured AI providers failed.';
      emit({ type: 'error', code: errCode, message: errMsg });
      return {
        status: errStatus,
        body: {
          ok: false,
          text: '',
          provider: activeProvider,
          model: activeModel,
          sessionId,
          steps,
          chartActions,
          pendingActions,
          tokensIn: totalTokensIn,
          tokensOut: totalTokensOut,
          estimatedCostUsd: totalEstimatedCostUsd,
          failovers,
          durationMs: Date.now() - startedAt,
          code: errCode,
          message: errMsg,
        },
      };
    }
  }

  const durationMs = Date.now() - startedAt;
  const resolvedText = finalText || 'Completed request.';

  // 5. Persist assistant message & token accounting in agentSessions + refresh quota
  if (userId) {
    const assistantMsgRecord: AgentSessionMessage = {
      id: `a-${crypto.randomUUID().slice(0, 12)}`,
      role: 'assistant',
      text: resolvedText,
      provider: activeProvider,
      model: activeModel,
      steps,
      chartActions,
      pendingActions,
      tokensIn: totalTokensIn,
      tokensOut: totalTokensOut,
      estimatedCostUsd: totalEstimatedCostUsd,
      durationMs,
      createdAt: new Date().toISOString(),
    };
    await upsertAgentSession(
      userId,
      {
        sessionId,
        symbol: currentSymbol,
        timeframe: currentTimeframe,
        providerId: activeProvider,
        appendMessages: [assistantMsgRecord],
        tokensDelta: totalTokensIn + totalTokensOut,
        estimatedCostDeltaUsd: totalEstimatedCostUsd,
      },
      db,
    );
    currentQuota = await getUserQuotaSummary(userId, db);
    emit({ type: 'quota', quota: currentQuota });
  }

  emit({
    type: 'done',
    text: resolvedText,
    provider: activeProvider,
    model: activeModel,
    sessionId,
    steps,
    chartActions,
    pendingActions,
    tokensIn: totalTokensIn,
    tokensOut: totalTokensOut,
    estimatedCostUsd: totalEstimatedCostUsd,
    durationMs,
  });

  return {
    status: 200,
    body: {
      ok: true,
      text: resolvedText,
      provider: activeProvider,
      model: activeModel,
      sessionId,
      steps,
      chartActions,
      pendingActions,
      ...(currentQuota ? { quota: currentQuota } : {}),
      tokensIn: totalTokensIn,
      tokensOut: totalTokensOut,
      estimatedCostUsd: totalEstimatedCostUsd,
      failovers,
      durationMs,
    },
  };
}

/**
 * Backward-compatible alias preserving existing imports of `runTradingAgent`.
 */
export async function runTradingAgent(
  req: AgentRunRequest | HardenedAgentRunRequest,
  options: RunAutonomousTradingAgentOptions = {},
): Promise<{
  status: number;
  body: HardenedAgentRunResponse;
}> {
  return runAutonomousTradingAgent(req as HardenedAgentRunRequest, options);
}
