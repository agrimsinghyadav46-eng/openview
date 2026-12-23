import { aiFailovers } from '../observability/metrics.js';
import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import type {
  ChartContextPayload,
  ConnectionErrorCode,
  GeminiConfig,
  GeminiInvokeRequest,
  GeminiInvokeResponse,
  GeminiTestResponse,
} from '../../shared/types.js';

export const DEFAULT_GEMINI_MODEL = 'gemini-4-hydrogen';
export const FALLBACK_GEMINI_MODEL = 'gemini-3.1-flash-lite';

const MAX_RETRIES = 1;
const RETRY_BASE_MS = 400;
const REQUEST_TIMEOUT_MS = 14_000;

function resolveApiKey(config?: GeminiConfig): string | null {
  const cfgKey = config?.apiKey?.trim();
  if (cfgKey) return cfgKey;
  const envKey = process.env.GEMINI_API_KEY?.trim();
  if (envKey) return envKey;
  return null;
}

export function isGeminiConfigured(config?: GeminiConfig): boolean {
  return Boolean(resolveApiKey(config));
}

export function getGeminiClient(config?: GeminiConfig): GoogleGenAI {
  const apiKey = resolveApiKey(config);
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is not configured on the server. Set your key in Settings > Secrets.',
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      timeout: REQUEST_TIMEOUT_MS,
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function sanitizeMessage(msg: string, secret?: string | null): string {
  if (!secret || secret.length < 4) return msg;
  return msg.split(secret).join('[REDACTED]');
}

function extractReadableError(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as { error?: { message?: string }; message?: string };
      if (parsed?.error?.message) return parsed.error.message;
      if (parsed?.message) return parsed.message;
    } catch {
      // keep raw
    }
  }
  return raw;
}

export function classifyGeminiError(
  err: unknown,
  secret?: string | null,
): { status: number; code: ConnectionErrorCode; message: string; retryable: boolean } {
  const raw = err instanceof Error ? err.message : String(err);
  const safe = sanitizeMessage(extractReadableError(raw), secret);
  const lower = safe.toLowerCase();

  if (lower.includes('api_key_invalid') || lower.includes('permission_denied') || lower.includes('403')) {
    return {
      status: 403,
      code: 'FORBIDDEN',
      message:
        'Gemini API key was rejected (403/invalid key). Check your API key in Settings > Secrets.',
      retryable: false,
    };
  }
  if (lower.includes('resource_exhausted') || lower.includes('429') || lower.includes('quota')) {
    return {
      status: 429,
      code: 'RATE_LIMITED',
      message:
        'Gemini rate limit or quota exceeded (429). Retry shortly or upgrade your key in Settings > Secrets.',
      retryable: true,
    };
  }
  if (lower.includes('not_found') || lower.includes('404')) {
    return {
      status: 404,
      code: 'MODEL_NOT_FOUND',
      message: `Requested Gemini model was not found: ${safe}`,
      retryable: false,
    };
  }
  if (
    lower.includes('504') ||
    lower.includes('503') ||
    lower.includes('502') ||
    lower.includes('500') ||
    lower.includes('deadline') ||
    lower.includes('unavailable') ||
    lower.includes('high demand') ||
    lower.includes('timeout') ||
    lower.includes('abort') ||
    lower.includes('econnreset')
  ) {
    return {
      status: 503,
      code: 'UNREACHABLE',
      message: `Gemini upstream is experiencing temporary high demand. ${safe}`,
      retryable: true,
    };
  }
  return {
    status: 502,
    code: 'UNKNOWN',
    message: safe || 'Gemini request failed.',
    retryable: false,
  };
}

export async function withGeminiRetry<T>(fn: () => Promise<T>): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const classified = classifyGeminiError(err, process.env.GEMINI_API_KEY);
      if (!classified.retryable || attempt === MAX_RETRIES) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, RETRY_BASE_MS * Math.pow(2, attempt)));
    }
  }
  throw lastErr;
}

const PRIMARY_COOLDOWN_MS = 60_000;
let primaryDegradedUntil = 0;

/**
 * Executes a Gemini SDK call on the primary model (`gemini-4-hydrogen`), and if the
 * upstream service returns a transient 503/504/429 high-demand spike, fails over
 * cleanly to the secondary real Gemini model (`gemini-3.1-flash-lite`) with a 60s
 * cooldown to avoid repeated timeout stalls across multi-turn agent steps.
 */
export async function withGeminiModelFailover<T>(
  fn: (model: string) => Promise<T>,
  preferredModel = DEFAULT_GEMINI_MODEL,
): Promise<{ result: T; modelUsed: string }> {
  const effectivePreferred =
    preferredModel === DEFAULT_GEMINI_MODEL && Date.now() < primaryDegradedUntil
      ? FALLBACK_GEMINI_MODEL
      : preferredModel;

  try {
    const result = await fn(effectivePreferred);
    return { result, modelUsed: effectivePreferred };
  } catch (err) {
    const classified = classifyGeminiError(err, process.env.GEMINI_API_KEY);
    if (
      effectivePreferred !== FALLBACK_GEMINI_MODEL &&
      (classified.code === 'UNREACHABLE' || classified.code === 'RATE_LIMITED')
    ) {
      if (effectivePreferred === DEFAULT_GEMINI_MODEL) {
        primaryDegradedUntil = Date.now() + PRIMARY_COOLDOWN_MS;
      }
      aiFailovers.inc({ from: effectivePreferred, to: FALLBACK_GEMINI_MODEL });
      const result = await withGeminiRetry(() => fn(FALLBACK_GEMINI_MODEL));
      return { result, modelUsed: FALLBACK_GEMINI_MODEL };
    }
    throw err;
  }
}

function buildContextualPrompt(req: GeminiInvokeRequest): string {
  const ctx: ChartContextPayload = req.chartContext;
  const parts: string[] = [];
  if (req.workflow === 'sql_copilot') {
    parts.push(
      'Role: Quantitative SQL Copilot. Generate valid BigQuery SQL using Table-Valued Functions (AI.FORECAST, AI.DETECT_ANOMALIES, ML.DESCRIBE_DATA) in the FROM clause.',
    );
  } else if (req.workflow === 'indicator_explainer') {
    parts.push(
      'Role: Institutional Quantitative Technical Analyst. Explain indicator readings, structure, and risk levels concisely with exact numbers.',
    );
  } else if (req.workflow === 'ta_brief') {
    parts.push(
      'Role: Quantitative Market Analyst. Provide a concise, actionable technical brief covering trend regime, key support/resistance, momentum, and risk invalidation.',
    );
  }
  parts.push(`Symbol: ${ctx.symbol} | Timeframe: ${ctx.timeframe}`);
  if (ctx.lastBar) {
    parts.push(
      `Latest Bar: O=${ctx.lastBar.open}, H=${ctx.lastBar.high}, L=${ctx.lastBar.low}, C=${ctx.lastBar.close}, V=${ctx.lastBar.volume}`,
    );
  }
  if (ctx.activeIndicators && ctx.activeIndicators.length > 0) {
    parts.push(
      `Active Indicators: ${ctx.activeIndicators
        .map((i) => `${i.name}(${Object.values(i.params).join(',')})`)
        .join(', ')}`,
    );
  }
  if (ctx.selectedRange) {
    parts.push(
      `Selected AI Range: ${ctx.selectedRange.barCount} bars from ${new Date(
        ctx.selectedRange.startTime * 1000,
      ).toISOString()} to ${new Date(ctx.selectedRange.endTime * 1000).toISOString()}`,
    );
  }
  if (ctx.recentBars && ctx.recentBars.length > 0) {
    parts.push(
      `Recent Closes: ${ctx.recentBars
        .slice(-10)
        .map((b) => b.close)
        .join(', ')}`,
    );
  }
  parts.push(`Prompt:\n${req.prompt.trim()}`);
  return parts.join('\n');
}

export async function testGeminiConnection(
  config?: GeminiConfig,
): Promise<{ status: number; body: GeminiTestResponse }> {
  const apiKey = resolveApiKey(config);
  if (!apiKey) {
    return {
      status: 400,
      body: {
        ok: false,
        code: 'MISSING_CREDENTIALS',
        message: 'GEMINI_API_KEY is not configured in Settings > Secrets.',
      },
    };
  }
  try {
    const ai = getGeminiClient(config);
    const { result: res, modelUsed } = await withGeminiModelFailover((model) =>
      ai.models.generateContent({
        model,
        contents: 'Reply with OK.',
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        },
      }),
    );
    return {
      status: 200,
      body: {
        ok: true,
        message: `Connected to Gemini (${modelUsed}).`,
        models: [modelUsed],
        ...(res.text ? {} : {}),
      },
    };
  } catch (err) {
    const classified = classifyGeminiError(err, apiKey);
    return {
      status: classified.status,
      body: {
        ok: false,
        code: classified.code,
        message: classified.message,
      },
    };
  }
}

export async function invokeGemini(
  config: GeminiConfig | undefined,
  req: GeminiInvokeRequest,
): Promise<{ status: number; body: GeminiInvokeResponse }> {
  if (!req.prompt || !req.prompt.trim()) {
    return {
      status: 400,
      body: {
        ok: false,
        code: 'BAD_REQUEST',
        message: 'Prompt cannot be empty.',
      },
    };
  }
  const apiKey = resolveApiKey(config);
  if (!apiKey) {
    return {
      status: 503,
      body: {
        ok: false,
        code: 'MISSING_CREDENTIALS',
        message: 'GEMINI_API_KEY is not configured on the server. Set it in Settings > Secrets.',
      },
    };
  }

  const model = DEFAULT_GEMINI_MODEL;
  const assembledInput = buildContextualPrompt(req);

  try {
    const ai = getGeminiClient(config);
    const { result: response } = await withGeminiModelFailover((activeModel) =>
      ai.models.generateContent({
        model: activeModel,
        contents: assembledInput,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        },
      }),
    );
    return {
      status: 200,
      body: {
        ok: true,
        text: response.text ?? '',
      },
    };
  } catch (err) {
    const classified = classifyGeminiError(err, apiKey);
    return {
      status: classified.status,
      body: {
        ok: false,
        code: classified.code,
        message: classified.message,
      },
    };
  }
}
