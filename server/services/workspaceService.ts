import { and, desc, eq, ne, sql } from 'drizzle-orm';
import {
  DEFAULT_CHART_LAYOUT_NAME,
  DEFAULT_WORKSPACE_WATCHLIST_NAME,
  DEFAULT_WORKSPACE_WATCHLIST_SYMBOLS,
  MAX_WATCHLIST_SYMBOLS,
  type AlertChannel,
  type CreateAlertInput,
  type CreateStrategyScriptInput,
  type RecordAlertEventInput,
  type RecordBacktestRunInput,
  type SaveChartLayoutInput,
  type UpdateAlertInput,
  type UpsertWatchlistInput,
  type WorkspaceAlert,
  type WorkspaceAlertEvent,
  type WorkspaceAlertKind,
  type WorkspaceBacktestRun,
  type WorkspaceChartLayout,
  type WorkspaceStrategyScript,
  type WorkspaceWatchlist,
} from '../../shared/workspaceTypes.js';
import { getDb, type AppDb } from '../db/client.js';
import {
  alertEvents,
  alerts,
  backtestRuns,
  chartLayouts,
  strategyScripts,
  watchlists,
  type Alert as AlertRow,
  type AlertEvent as AlertEventRow,
  type BacktestRun as BacktestRunRow,
  type ChartLayout as ChartLayoutRow,
  type StrategyScript as StrategyScriptRow,
  type Watchlist as WatchlistRow,
} from '../db/schema.js';
import {
  assertPublicHttpsUrl,
  SsrfBlockedError,
  type AssertPublicHttpsOptions,
} from '../security/ssrf.js';

// ============================================================================
// Errors & Options
// ============================================================================

export class WorkspaceValidationError extends Error {
  readonly statusCode = 400;
  readonly code: string;

  constructor(message: string, code = 'VALIDATION_ERROR') {
    super(message);
    this.name = 'WorkspaceValidationError';
    this.code = code;
  }
}

export class WorkspaceNotFoundError extends Error {
  readonly statusCode = 404;
  readonly code = 'NOT_FOUND';

  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceNotFoundError';
  }
}

export interface AlertValidationOptions {
  ssrf?: AssertPublicHttpsOptions;
}

export interface EnsureWorkspaceDefaultsResult {
  watchlist: WorkspaceWatchlist;
  activeLayout: WorkspaceChartLayout;
}

const VALID_ALERT_KINDS = new Set<WorkspaceAlertKind>([
  'price_above',
  'price_below',
  'volatility_cluster',
  'strategy_signal',
]);

const BUILTIN_ALERT_CHANNELS = new Set<string>([
  'in_app',
  'email',
  'push',
  'sound',
  'toast',
]);

const URL_CHANNEL_KEYS = new Set<string>([
  'url',
  'webhookUrl',
  'webhook_url',
  'endpoint',
  'href',
  'targetUrl',
  'callbackUrl',
]);

const MAX_ALERT_CHANNELS = 10;
const MAX_DRAWINGS_PER_LAYOUT = 2_000;
const MAX_INDICATORS_PER_LAYOUT = 100;
const DEFAULT_EVENTS_LIMIT = 50;
const MAX_EVENTS_LIMIT = 200;
const DEFAULT_BACKTESTS_LIMIT = 50;
const MAX_BACKTESTS_LIMIT = 200;

/**
 * Per-(db, userId) in-flight coalescer so concurrent calls to
 * ensureUserWorkspaceDefaults never create duplicate default rows.
 */
const defaultsInFlightByDb = new WeakMap<
  object,
  Map<string, Promise<EnsureWorkspaceDefaultsResult>>
>();

// ============================================================================
// Row Mappers & Normalization Helpers
// ============================================================================

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapWatchlist(row: WatchlistRow): WorkspaceWatchlist {
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    symbols: Array.isArray(row.symbols) ? [...row.symbols] : [],
    isDefault: row.isDefault,
    createdAt: toIsoString(row.createdAt),
    updatedAt: toIsoString(row.updatedAt),
  };
}

function mapChartLayout(row: ChartLayoutRow): WorkspaceChartLayout {
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    symbol: row.symbol,
    timeframe: row.timeframe,
    chartStyle: row.chartStyle,
    indicators: Array.isArray(row.indicators) ? row.indicators : [],
    drawings: Array.isArray(row.drawings) ? row.drawings : [],
    appearance:
      row.appearance && typeof row.appearance === 'object' && !Array.isArray(row.appearance)
        ? row.appearance
        : {},
    isDefault: row.isDefault,
    createdAt: toIsoString(row.createdAt),
    updatedAt: toIsoString(row.updatedAt),
  };
}

function mapAlert(row: AlertRow): WorkspaceAlert {
  return {
    id: row.id,
    userId: row.userId,
    symbol: row.symbol,
    kind: row.kind,
    condition:
      row.condition && typeof row.condition === 'object' && !Array.isArray(row.condition)
        ? row.condition
        : {},
    channels: Array.isArray(row.channels) ? row.channels : ['in_app'],
    cooldownSeconds: row.cooldownSeconds,
    active: row.active,
    lastTriggeredAt: row.lastTriggeredAt ? toIsoString(row.lastTriggeredAt) : null,
    triggerCount: row.triggerCount,
    createdAt: toIsoString(row.createdAt),
    updatedAt: toIsoString(row.updatedAt),
  };
}

function mapAlertEvent(row: AlertEventRow): WorkspaceAlertEvent {
  return {
    id: row.id,
    alertId: row.alertId,
    userId: row.userId,
    symbol: row.symbol,
    message: row.message,
    payload:
      row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload)
        ? row.payload
        : {},
    deliveryStatus: row.deliveryStatus,
    createdAt: toIsoString(row.createdAt),
  };
}

function mapStrategyScript(row: StrategyScriptRow): WorkspaceStrategyScript {
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    language: row.language,
    sourceCode: row.sourceCode,
    config:
      row.config && typeof row.config === 'object' && !Array.isArray(row.config)
        ? row.config
        : {},
    createdAt: toIsoString(row.createdAt),
    updatedAt: toIsoString(row.updatedAt),
  };
}

function mapBacktestRun(row: BacktestRunRow): WorkspaceBacktestRun {
  return {
    id: row.id,
    userId: row.userId,
    strategyId: row.strategyId ?? null,
    symbol: row.symbol,
    timeframe: row.timeframe,
    params:
      row.params && typeof row.params === 'object' && !Array.isArray(row.params)
        ? row.params
        : {},
    metrics:
      row.metrics && typeof row.metrics === 'object' && !Array.isArray(row.metrics)
        ? row.metrics
        : {},
    trades: Array.isArray(row.trades) ? row.trades : [],
    equityCurve: Array.isArray(row.equityCurve) ? row.equityCurve : [],
    zeroLookaheadPassed: row.zeroLookaheadPassed,
    createdAt: toIsoString(row.createdAt),
  };
}

function assertNonEmptyUserId(userId: string): string {
  const trimmed = typeof userId === 'string' ? userId.trim() : '';
  if (!trimmed) {
    throw new WorkspaceValidationError('Authenticated userId is required.', 'INVALID_USER_ID');
  }
  return trimmed;
}

export function normalizeSymbol(raw: string): string {
  const normalized = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (!normalized || normalized.length > 32 || /[\s\u0000-\u001f\u007f]/.test(normalized)) {
    throw new WorkspaceValidationError('Symbol must be a valid ticker string (1-32 chars).', 'INVALID_SYMBOL');
  }
  return normalized;
}

export function normalizeWatchlistSymbols(symbols: readonly string[]): string[] {
  if (!Array.isArray(symbols)) {
    throw new WorkspaceValidationError('Watchlist symbols must be an array.', 'INVALID_SYMBOLS');
  }

  const seen = new Set<string>();
  const normalized: string[] = [];

  for (const raw of symbols) {
    if (typeof raw !== 'string') continue;
    const sym = raw.trim().toUpperCase();
    if (!sym || sym.length > 32 || /[\s\u0000-\u001f\u007f]/.test(sym)) continue;
    if (seen.has(sym)) continue;
    seen.add(sym);
    normalized.push(sym);
    if (normalized.length >= MAX_WATCHLIST_SYMBOLS) break;
  }

  return normalized;
}

function clampLimit(limit: number | undefined, fallback: number, max: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return fallback;
  const intVal = Math.trunc(limit);
  if (intVal < 1) return 1;
  if (intVal > max) return max;
  return intVal;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isWebhookChannelObject(channel: AlertChannel): boolean {
  if (!isPlainRecord(channel)) return false;
  const rawType =
    typeof channel.type === 'string'
      ? channel.type.trim().toLowerCase()
      : typeof channel.kind === 'string'
        ? channel.kind.trim().toLowerCase()
        : typeof channel.channel === 'string'
          ? channel.channel.trim().toLowerCase()
          : '';
  if (rawType === 'webhook') return true;
  return Object.keys(channel).some((key) => URL_CHANNEL_KEYS.has(key));
}

function isWebhookChannelEntry(channel: AlertChannel): boolean {
  if (typeof channel === 'string') {
    const lower = channel.trim().toLowerCase();
    return !BUILTIN_ALERT_CHANNELS.has(lower);
  }
  return isWebhookChannelObject(channel);
}

/**
 * Validates and normalizes alert delivery channels, enforcing strict SSRF protection
 * via `assertPublicHttpsUrl` on EVERY webhook URL (string or object channel).
 */
export async function validateAlertChannels(
  rawChannels: readonly AlertChannel[] | undefined,
  options?: AlertValidationOptions,
): Promise<Array<string | Record<string, unknown>>> {
  const input = rawChannels === undefined ? ['in_app'] : rawChannels;

  if (!Array.isArray(input) || input.length === 0) {
    throw new WorkspaceValidationError(
      'At least one alert delivery channel is required.',
      'INVALID_CHANNELS',
    );
  }
  if (input.length > MAX_ALERT_CHANNELS) {
    throw new WorkspaceValidationError(
      `Alert cannot exceed ${MAX_ALERT_CHANNELS} delivery channels.`,
      'INVALID_CHANNELS',
    );
  }

  const sanitized: Array<string | Record<string, unknown>> = [];

  for (const entry of input) {
    if (typeof entry === 'string') {
      const trimmed = entry.trim();
      if (!trimmed) {
        throw new WorkspaceValidationError(
          'Alert channel string cannot be empty.',
          'INVALID_CHANNELS',
        );
      }

      const lower = trimmed.toLowerCase();
      if (BUILTIN_ALERT_CHANNELS.has(lower)) {
        sanitized.push(lower);
        continue;
      }

      if (lower.startsWith('webhook:')) {
        const targetUrl = trimmed.slice('webhook:'.length).trim();
        const verified = await assertPublicHttpsUrl(targetUrl, options?.ssrf);
        sanitized.push(`webhook:${verified.normalized}`);
        continue;
      }

      // Any non-builtin string channel is treated as an outbound webhook URL and must pass SSRF validation.
      const verified = await assertPublicHttpsUrl(trimmed, options?.ssrf);
      sanitized.push(verified.normalized);
      continue;
    }

    if (isPlainRecord(entry)) {
      const copy: Record<string, unknown> = { ...entry };
      const rawType =
        typeof copy.type === 'string'
          ? copy.type.trim().toLowerCase()
          : typeof copy.kind === 'string'
            ? copy.kind.trim().toLowerCase()
            : typeof copy.channel === 'string'
              ? copy.channel.trim().toLowerCase()
              : '';

      let validatedUrlCount = 0;

      for (const [key, value] of Object.entries(copy)) {
        const looksLikeUrlValue = typeof value === 'string' && value.includes('://');
        if (URL_CHANNEL_KEYS.has(key) || looksLikeUrlValue) {
          if (typeof value !== 'string' || !value.trim()) {
            throw new SsrfBlockedError(
              `Webhook channel field "${key}" must be a valid https:// URL.`,
              'INVALID_URL',
            );
          }
          const verified = await assertPublicHttpsUrl(value, options?.ssrf);
          copy[key] = verified.normalized;
          validatedUrlCount += 1;
        }
      }

      if (rawType === 'webhook' && validatedUrlCount === 0) {
        throw new SsrfBlockedError(
          'Webhook alert channel requires a valid https:// url.',
          'INVALID_URL',
        );
      }

      if (!rawType && validatedUrlCount === 0) {
        throw new WorkspaceValidationError(
          'Alert channel object must specify a valid channel type or webhook url.',
          'INVALID_CHANNELS',
        );
      }

      if (rawType && rawType !== 'webhook' && !BUILTIN_ALERT_CHANNELS.has(rawType)) {
        throw new WorkspaceValidationError(
          `Unsupported alert channel type "${rawType}".`,
          'INVALID_CHANNELS',
        );
      }

      if (typeof copy.type === 'string') {
        copy.type = rawType;
      }
      sanitized.push(copy);
      continue;
    }

    throw new WorkspaceValidationError(
      'Alert channel entries must be strings or objects.',
      'INVALID_CHANNELS',
    );
  }

  return sanitized;
}

function buildMergedCondition(
  base: Record<string, unknown>,
  patch: {
    condition?: Record<string, unknown>;
    targetPrice?: number;
    threshold?: number;
    note?: string | null;
  },
): Record<string, unknown> {
  const next: Record<string, unknown> = patch.condition
    ? { ...patch.condition }
    : { ...base };

  if (patch.targetPrice !== undefined) {
    if (!Number.isFinite(patch.targetPrice) || patch.targetPrice <= 0) {
      throw new WorkspaceValidationError(
        'Alert targetPrice must be a finite positive number.',
        'INVALID_CONDITION',
      );
    }
    next.targetPrice = patch.targetPrice;
  }

  if (patch.threshold !== undefined) {
    if (!Number.isFinite(patch.threshold)) {
      throw new WorkspaceValidationError(
        'Alert threshold must be a finite number.',
        'INVALID_CONDITION',
      );
    }
    next.threshold = patch.threshold;
  }

  if (patch.note !== undefined) {
    if (patch.note === null || patch.note.trim() === '') {
      delete next.note;
    } else {
      next.note = patch.note.trim();
    }
  }

  return next;
}

// ============================================================================
// 1. Default Provisioning (Idempotent)
// ============================================================================

async function runEnsureUserWorkspaceDefaults(
  userId: string,
  db: AppDb,
): Promise<EnsureWorkspaceDefaultsResult> {
  return db.transaction(async (tx) => {
    // 1) Default Watchlist
    const existingWatchlists = await tx
      .select()
      .from(watchlists)
      .where(eq(watchlists.userId, userId))
      .orderBy(desc(watchlists.isDefault), desc(watchlists.updatedAt));

    let watchlistRow: WatchlistRow;
    if (existingWatchlists.length === 0) {
      const [created] = await tx
        .insert(watchlists)
        .values({
          userId,
          name: DEFAULT_WORKSPACE_WATCHLIST_NAME,
          symbols: [...DEFAULT_WORKSPACE_WATCHLIST_SYMBOLS],
          isDefault: true,
        })
        .returning();
      watchlistRow = created;
    } else if (!existingWatchlists[0].isDefault) {
      const [promoted] = await tx
        .update(watchlists)
        .set({ isDefault: true, updatedAt: new Date() })
        .where(
          and(eq(watchlists.id, existingWatchlists[0].id), eq(watchlists.userId, userId)),
        )
        .returning();
      watchlistRow = promoted;
    } else {
      watchlistRow = existingWatchlists[0];
    }

    // 2) Default Chart Layout
    const existingLayouts = await tx
      .select()
      .from(chartLayouts)
      .where(eq(chartLayouts.userId, userId))
      .orderBy(desc(chartLayouts.isDefault), desc(chartLayouts.updatedAt));

    let layoutRow: ChartLayoutRow;
    if (existingLayouts.length === 0) {
      const [created] = await tx
        .insert(chartLayouts)
        .values({
          userId,
          name: DEFAULT_CHART_LAYOUT_NAME,
          symbol: 'AAPL',
          timeframe: '1D',
          chartStyle: 'candles',
          indicators: [],
          drawings: [],
          appearance: {},
          isDefault: true,
        })
        .returning();
      layoutRow = created;
    } else if (!existingLayouts[0].isDefault) {
      const [promoted] = await tx
        .update(chartLayouts)
        .set({ isDefault: true, updatedAt: new Date() })
        .where(
          and(eq(chartLayouts.id, existingLayouts[0].id), eq(chartLayouts.userId, userId)),
        )
        .returning();
      layoutRow = promoted;
    } else {
      layoutRow = existingLayouts[0];
    }

    return {
      watchlist: mapWatchlist(watchlistRow),
      activeLayout: mapChartLayout(layoutRow),
    };
  });
}

/**
 * Idempotently ensures a user has a default watchlist and default chart layout.
 * Safe under repeated or concurrent invocations.
 */
export async function ensureUserWorkspaceDefaults(
  userId: string,
  db: AppDb = getDb(),
): Promise<EnsureWorkspaceDefaultsResult> {
  const uid = assertNonEmptyUserId(userId);

  let perUserMap = defaultsInFlightByDb.get(db as object);
  if (!perUserMap) {
    perUserMap = new Map();
    defaultsInFlightByDb.set(db as object, perUserMap);
  }

  const existing = perUserMap.get(uid);
  if (existing) {
    return existing;
  }

  const promise = runEnsureUserWorkspaceDefaults(uid, db).finally(() => {
    perUserMap?.delete(uid);
  });
  perUserMap.set(uid, promise);
  return promise;
}

// ============================================================================
// 2. Watchlists
// ============================================================================

export async function getDefaultWatchlist(
  userId: string,
  db: AppDb = getDb(),
): Promise<WorkspaceWatchlist | null> {
  const uid = assertNonEmptyUserId(userId);
  const rows = await db
    .select()
    .from(watchlists)
    .where(eq(watchlists.userId, uid))
    .orderBy(desc(watchlists.isDefault), desc(watchlists.updatedAt))
    .limit(1);

  return rows[0] ? mapWatchlist(rows[0]) : null;
}

export async function upsertDefaultWatchlist(
  userId: string,
  input: UpsertWatchlistInput,
  db: AppDb = getDb(),
): Promise<WorkspaceWatchlist> {
  const uid = assertNonEmptyUserId(userId);
  const symbols = normalizeWatchlistSymbols(input.symbols);
  const trimmedName = input.name?.trim();
  if (input.name !== undefined && !trimmedName) {
    throw new WorkspaceValidationError('Watchlist name cannot be blank.', 'INVALID_NAME');
  }

  return db.transaction(async (tx) => {
    const existing = await tx
      .select()
      .from(watchlists)
      .where(eq(watchlists.userId, uid))
      .orderBy(desc(watchlists.isDefault), desc(watchlists.updatedAt))
      .limit(1);

    if (existing[0]) {
      const [updated] = await tx
        .update(watchlists)
        .set({
          name: trimmedName ?? existing[0].name,
          symbols,
          isDefault: true,
          updatedAt: new Date(),
        })
        .where(and(eq(watchlists.id, existing[0].id), eq(watchlists.userId, uid)))
        .returning();
      return mapWatchlist(updated);
    }

    const [created] = await tx
      .insert(watchlists)
      .values({
        userId: uid,
        name: trimmedName ?? DEFAULT_WORKSPACE_WATCHLIST_NAME,
        symbols,
        isDefault: true,
      })
      .returning();

    return mapWatchlist(created);
  });
}

// ============================================================================
// 3. Chart Layouts & Drawings
// ============================================================================

export async function listChartLayouts(
  userId: string,
  db: AppDb = getDb(),
): Promise<WorkspaceChartLayout[]> {
  const uid = assertNonEmptyUserId(userId);
  const rows = await db
    .select()
    .from(chartLayouts)
    .where(eq(chartLayouts.userId, uid))
    .orderBy(desc(chartLayouts.isDefault), desc(chartLayouts.updatedAt));

  return rows.map(mapChartLayout);
}

export async function getActiveChartLayout(
  userId: string,
  db: AppDb = getDb(),
): Promise<WorkspaceChartLayout | null> {
  const uid = assertNonEmptyUserId(userId);
  const rows = await db
    .select()
    .from(chartLayouts)
    .where(eq(chartLayouts.userId, uid))
    .orderBy(desc(chartLayouts.isDefault), desc(chartLayouts.updatedAt))
    .limit(1);

  return rows[0] ? mapChartLayout(rows[0]) : null;
}

export async function saveActiveChartLayout(
  userId: string,
  payload: SaveChartLayoutInput,
  db: AppDb = getDb(),
): Promise<WorkspaceChartLayout> {
  const uid = assertNonEmptyUserId(userId);

  const normalizedSymbol =
    payload.symbol !== undefined ? normalizeSymbol(payload.symbol) : undefined;
  const trimmedName = payload.name !== undefined ? payload.name.trim() : undefined;
  if (payload.name !== undefined && !trimmedName) {
    throw new WorkspaceValidationError('Chart layout name cannot be blank.', 'INVALID_NAME');
  }
  if (payload.indicators && payload.indicators.length > MAX_INDICATORS_PER_LAYOUT) {
    throw new WorkspaceValidationError(
      `Chart layout cannot exceed ${MAX_INDICATORS_PER_LAYOUT} indicators.`,
      'INVALID_INDICATORS',
    );
  }
  if (payload.drawings && payload.drawings.length > MAX_DRAWINGS_PER_LAYOUT) {
    throw new WorkspaceValidationError(
      `Chart layout cannot exceed ${MAX_DRAWINGS_PER_LAYOUT} drawings.`,
      'INVALID_DRAWINGS',
    );
  }

  return db.transaction(async (tx) => {
    // Explicit ID update: enforce strict multi-tenant ownership
    if (payload.id) {
      const [existingById] = await tx
        .select()
        .from(chartLayouts)
        .where(and(eq(chartLayouts.id, payload.id), eq(chartLayouts.userId, uid)))
        .limit(1);

      if (!existingById) {
        throw new WorkspaceNotFoundError('Chart layout not found.');
      }

      const makeDefault = payload.isDefault ?? true;
      if (makeDefault) {
        await tx
          .update(chartLayouts)
          .set({ isDefault: false })
          .where(and(eq(chartLayouts.userId, uid), ne(chartLayouts.id, existingById.id)));
      }

      const [updated] = await tx
        .update(chartLayouts)
        .set({
          name: trimmedName ?? existingById.name,
          symbol: normalizedSymbol ?? existingById.symbol,
          timeframe: payload.timeframe?.trim() || existingById.timeframe,
          chartStyle: payload.chartStyle?.trim() || existingById.chartStyle,
          indicators: payload.indicators ?? existingById.indicators,
          drawings: payload.drawings ?? existingById.drawings,
          appearance: payload.appearance ?? existingById.appearance,
          isDefault: makeDefault,
          updatedAt: new Date(),
        })
        .where(and(eq(chartLayouts.id, existingById.id), eq(chartLayouts.userId, uid)))
        .returning();

      return mapChartLayout(updated);
    }

    // Create additional named layout if explicitly requested
    if (payload.createNew) {
      const makeDefault = payload.isDefault ?? true;
      if (makeDefault) {
        await tx
          .update(chartLayouts)
          .set({ isDefault: false })
          .where(eq(chartLayouts.userId, uid));
      }

      const [created] = await tx
        .insert(chartLayouts)
        .values({
          userId: uid,
          name: trimmedName ?? DEFAULT_CHART_LAYOUT_NAME,
          symbol: normalizedSymbol ?? 'AAPL',
          timeframe: payload.timeframe?.trim() || '1D',
          chartStyle: payload.chartStyle?.trim() || 'candles',
          indicators: payload.indicators ?? [],
          drawings: payload.drawings ?? [],
          appearance: payload.appearance ?? {},
          isDefault: makeDefault,
        })
        .returning();

      return mapChartLayout(created);
    }

    // Upsert active/default layout for userId
    const existing = await tx
      .select()
      .from(chartLayouts)
      .where(eq(chartLayouts.userId, uid))
      .orderBy(desc(chartLayouts.isDefault), desc(chartLayouts.updatedAt))
      .limit(1);

    if (existing[0]) {
      const [updated] = await tx
        .update(chartLayouts)
        .set({
          name: trimmedName ?? existing[0].name,
          symbol: normalizedSymbol ?? existing[0].symbol,
          timeframe: payload.timeframe?.trim() || existing[0].timeframe,
          chartStyle: payload.chartStyle?.trim() || existing[0].chartStyle,
          indicators: payload.indicators ?? existing[0].indicators,
          drawings: payload.drawings ?? existing[0].drawings,
          appearance: payload.appearance ?? existing[0].appearance,
          isDefault: true,
          updatedAt: new Date(),
        })
        .where(and(eq(chartLayouts.id, existing[0].id), eq(chartLayouts.userId, uid)))
        .returning();

      return mapChartLayout(updated);
    }

    const [created] = await tx
      .insert(chartLayouts)
      .values({
        userId: uid,
        name: trimmedName ?? DEFAULT_CHART_LAYOUT_NAME,
        symbol: normalizedSymbol ?? 'AAPL',
        timeframe: payload.timeframe?.trim() || '1D',
        chartStyle: payload.chartStyle?.trim() || 'candles',
        indicators: payload.indicators ?? [],
        drawings: payload.drawings ?? [],
        appearance: payload.appearance ?? {},
        isDefault: true,
      })
      .returning();

    return mapChartLayout(created);
  });
}

export async function deleteChartLayout(
  userId: string,
  layoutId: string,
  db: AppDb = getDb(),
): Promise<boolean> {
  const uid = assertNonEmptyUserId(userId);
  const trimmedId = layoutId.trim();
  if (!trimmedId) return false;

  return db.transaction(async (tx) => {
    const deleted = await tx
      .delete(chartLayouts)
      .where(and(eq(chartLayouts.id, trimmedId), eq(chartLayouts.userId, uid)))
      .returning({ id: chartLayouts.id, isDefault: chartLayouts.isDefault });

    if (deleted.length === 0) {
      return false;
    }

    // If the active/default layout was deleted, promote the latest remaining layout for this user
    if (deleted[0].isDefault) {
      const remaining = await tx
        .select({ id: chartLayouts.id })
        .from(chartLayouts)
        .where(eq(chartLayouts.userId, uid))
        .orderBy(desc(chartLayouts.updatedAt))
        .limit(1);

      if (remaining[0]) {
        await tx
          .update(chartLayouts)
          .set({ isDefault: true, updatedAt: new Date() })
          .where(and(eq(chartLayouts.id, remaining[0].id), eq(chartLayouts.userId, uid)));
      }
    }

    return true;
  });
}

// ============================================================================
// 4. Alerts & Alert Events
// ============================================================================

export async function listAlerts(
  userId: string,
  db: AppDb = getDb(),
): Promise<WorkspaceAlert[]> {
  const uid = assertNonEmptyUserId(userId);
  const rows = await db
    .select()
    .from(alerts)
    .where(eq(alerts.userId, uid))
    .orderBy(desc(alerts.createdAt));

  return rows.map(mapAlert);
}

export async function listAlertEvents(
  userId: string,
  limit = DEFAULT_EVENTS_LIMIT,
  db: AppDb = getDb(),
): Promise<WorkspaceAlertEvent[]> {
  const uid = assertNonEmptyUserId(userId);
  const safeLimit = clampLimit(limit, DEFAULT_EVENTS_LIMIT, MAX_EVENTS_LIMIT);

  const rows = await db
    .select()
    .from(alertEvents)
    .where(eq(alertEvents.userId, uid))
    .orderBy(desc(alertEvents.createdAt))
    .limit(safeLimit);

  return rows.map(mapAlertEvent);
}

export async function createAlert(
  userId: string,
  payload: CreateAlertInput,
  db: AppDb = getDb(),
  options?: AlertValidationOptions,
): Promise<WorkspaceAlert> {
  const uid = assertNonEmptyUserId(userId);
  const symbol = normalizeSymbol(payload.symbol);

  if (!VALID_ALERT_KINDS.has(payload.kind)) {
    throw new WorkspaceValidationError(`Unsupported alert kind "${String(payload.kind)}".`, 'INVALID_ALERT_KIND');
  }

  const condition = buildMergedCondition({}, payload);

  const rawChannels: AlertChannel[] =
    payload.channels !== undefined ? [...payload.channels] : ['in_app'];

  if (payload.webhookUrl !== undefined && payload.webhookUrl.trim() !== '') {
    rawChannels.push({ type: 'webhook', url: payload.webhookUrl.trim() });
  }

  // Enforces SSRF protection via assertPublicHttpsUrl on all webhook channels
  const validatedChannels = await validateAlertChannels(rawChannels, options);

  const cooldownSeconds =
    payload.cooldownSeconds !== undefined ? Math.trunc(payload.cooldownSeconds) : 60;
  if (!Number.isFinite(cooldownSeconds) || cooldownSeconds < 0) {
    throw new WorkspaceValidationError(
      'cooldownSeconds must be a non-negative integer.',
      'INVALID_COOLDOWN',
    );
  }

  const [created] = await db
    .insert(alerts)
    .values({
      userId: uid,
      symbol,
      kind: payload.kind,
      condition,
      channels: validatedChannels,
      cooldownSeconds,
      active: payload.active ?? true,
    })
    .returning();

  return mapAlert(created);
}

export async function updateAlert(
  userId: string,
  alertId: string,
  patch: UpdateAlertInput,
  db: AppDb = getDb(),
  options?: AlertValidationOptions,
): Promise<WorkspaceAlert | null> {
  const uid = assertNonEmptyUserId(userId);
  const trimmedId = alertId.trim();
  if (!trimmedId) return null;

  if (patch.kind !== undefined && !VALID_ALERT_KINDS.has(patch.kind)) {
    throw new WorkspaceValidationError(`Unsupported alert kind "${String(patch.kind)}".`, 'INVALID_ALERT_KIND');
  }

  const normalizedSymbol =
    patch.symbol !== undefined ? normalizeSymbol(patch.symbol) : undefined;

  if (patch.cooldownSeconds !== undefined) {
    if (!Number.isFinite(patch.cooldownSeconds) || patch.cooldownSeconds < 0) {
      throw new WorkspaceValidationError(
        'cooldownSeconds must be a non-negative integer.',
        'INVALID_COOLDOWN',
      );
    }
  }

  // Pre-validate explicitly provided channels / webhookUrl before touching the DB
  let validatedExplicitChannels: Array<string | Record<string, unknown>> | undefined;
  if (patch.channels !== undefined) {
    const combined = [...patch.channels];
    if (typeof patch.webhookUrl === 'string' && patch.webhookUrl.trim() !== '') {
      combined.push({ type: 'webhook', url: patch.webhookUrl.trim() });
    }
    validatedExplicitChannels = await validateAlertChannels(combined, options);
  } else if (typeof patch.webhookUrl === 'string' && patch.webhookUrl.trim() !== '') {
    await assertPublicHttpsUrl(patch.webhookUrl.trim(), options?.ssrf);
  }

  // Strict multi-tenant ownership lookup
  const [existing] = await db
    .select()
    .from(alerts)
    .where(and(eq(alerts.id, trimmedId), eq(alerts.userId, uid)))
    .limit(1);

  if (!existing) {
    return null;
  }

  const hasConditionPatch =
    patch.condition !== undefined ||
    patch.targetPrice !== undefined ||
    patch.threshold !== undefined ||
    patch.note !== undefined;

  const nextCondition = hasConditionPatch
    ? buildMergedCondition(
        isPlainRecord(existing.condition) ? existing.condition : {},
        patch,
      )
    : existing.condition;

  let nextChannels: Array<string | Record<string, unknown>> = existing.channels;
  if (validatedExplicitChannels !== undefined) {
    nextChannels = validatedExplicitChannels;
  } else if (patch.webhookUrl !== undefined) {
    const nonWebhookChannels = existing.channels.filter((ch) => !isWebhookChannelEntry(ch));
    if (patch.webhookUrl === null || patch.webhookUrl.trim() === '') {
      nextChannels = nonWebhookChannels.length > 0 ? nonWebhookChannels : ['in_app'];
    } else {
      const verified = await assertPublicHttpsUrl(patch.webhookUrl.trim(), options?.ssrf);
      nextChannels = [
        ...(nonWebhookChannels.length > 0 ? nonWebhookChannels : ['in_app']),
        { type: 'webhook', url: verified.normalized },
      ];
    }
  }

  const [updated] = await db
    .update(alerts)
    .set({
      symbol: normalizedSymbol ?? existing.symbol,
      kind: patch.kind ?? existing.kind,
      condition: nextCondition,
      channels: nextChannels,
      cooldownSeconds:
        patch.cooldownSeconds !== undefined
          ? Math.trunc(patch.cooldownSeconds)
          : existing.cooldownSeconds,
      active: patch.active !== undefined ? patch.active : existing.active,
      updatedAt: new Date(),
    })
    .where(and(eq(alerts.id, trimmedId), eq(alerts.userId, uid)))
    .returning();

  return updated ? mapAlert(updated) : null;
}

export async function deleteAlert(
  userId: string,
  alertId: string,
  db: AppDb = getDb(),
): Promise<boolean> {
  const uid = assertNonEmptyUserId(userId);
  const trimmedId = alertId.trim();
  if (!trimmedId) return false;

  const deleted = await db
    .delete(alerts)
    .where(and(eq(alerts.id, trimmedId), eq(alerts.userId, uid)))
    .returning({ id: alerts.id });

  return deleted.length > 0;
}

/**
 * Records a fired alert event scoped strictly to the alert's owner and increments
 * the parent alert's trigger count / lastTriggeredAt atomically.
 */
export async function recordAlertEvent(
  userId: string,
  payload: RecordAlertEventInput,
  db: AppDb = getDb(),
): Promise<WorkspaceAlertEvent> {
  const uid = assertNonEmptyUserId(userId);
  const alertId = payload.alertId.trim();
  const message = payload.message.trim();
  if (!alertId || !message) {
    throw new WorkspaceValidationError(
      'alertId and message are required to record an alert event.',
      'INVALID_ALERT_EVENT',
    );
  }

  return db.transaction(async (tx) => {
    const [ownedAlert] = await tx
      .select()
      .from(alerts)
      .where(and(eq(alerts.id, alertId), eq(alerts.userId, uid)))
      .limit(1);

    if (!ownedAlert) {
      throw new WorkspaceNotFoundError('Alert not found.');
    }

    const eventSymbol = payload.symbol ? normalizeSymbol(payload.symbol) : ownedAlert.symbol;
    const now = new Date();

    const [createdEvent] = await tx
      .insert(alertEvents)
      .values({
        alertId: ownedAlert.id,
        userId: uid,
        symbol: eventSymbol,
        message,
        payload: payload.payload ?? {},
        deliveryStatus: payload.deliveryStatus?.trim() || 'delivered',
      })
      .returning();

    await tx
      .update(alerts)
      .set({
        lastTriggeredAt: now,
        triggerCount: sql`${alerts.triggerCount} + 1`,
        updatedAt: now,
      })
      .where(and(eq(alerts.id, ownedAlert.id), eq(alerts.userId, uid)));

    return mapAlertEvent(createdEvent);
  });
}

// ============================================================================
// 5. Strategy Scripts & Backtest Runs
// ============================================================================

export async function listStrategyScripts(
  userId: string,
  db: AppDb = getDb(),
): Promise<WorkspaceStrategyScript[]> {
  const uid = assertNonEmptyUserId(userId);
  const rows = await db
    .select()
    .from(strategyScripts)
    .where(eq(strategyScripts.userId, uid))
    .orderBy(desc(strategyScripts.updatedAt), desc(strategyScripts.createdAt));

  return rows.map(mapStrategyScript);
}

export async function createStrategyScript(
  userId: string,
  payload: CreateStrategyScriptInput,
  db: AppDb = getDb(),
): Promise<WorkspaceStrategyScript> {
  const uid = assertNonEmptyUserId(userId);
  const name = payload.name?.trim();
  if (!name) {
    throw new WorkspaceValidationError('Strategy name is required.', 'INVALID_NAME');
  }
  if (!payload.sourceCode || !payload.sourceCode.trim()) {
    throw new WorkspaceValidationError(
      'Strategy sourceCode is required.',
      'INVALID_SOURCE_CODE',
    );
  }

  const [created] = await db
    .insert(strategyScripts)
    .values({
      userId: uid,
      name,
      language: payload.language?.trim() || 'typescript',
      sourceCode: payload.sourceCode,
      config: payload.config ?? {},
    })
    .returning();

  return mapStrategyScript(created);
}

export async function deleteStrategyScript(
  userId: string,
  scriptId: string,
  db: AppDb = getDb(),
): Promise<boolean> {
  const uid = assertNonEmptyUserId(userId);
  const trimmedId = scriptId.trim();
  if (!trimmedId) return false;

  const deleted = await db
    .delete(strategyScripts)
    .where(and(eq(strategyScripts.id, trimmedId), eq(strategyScripts.userId, uid)))
    .returning({ id: strategyScripts.id });

  return deleted.length > 0;
}

export async function listBacktestRuns(
  userId: string,
  limit = DEFAULT_BACKTESTS_LIMIT,
  db: AppDb = getDb(),
): Promise<WorkspaceBacktestRun[]> {
  const uid = assertNonEmptyUserId(userId);
  const safeLimit = clampLimit(limit, DEFAULT_BACKTESTS_LIMIT, MAX_BACKTESTS_LIMIT);

  const rows = await db
    .select()
    .from(backtestRuns)
    .where(eq(backtestRuns.userId, uid))
    .orderBy(desc(backtestRuns.createdAt))
    .limit(safeLimit);

  return rows.map(mapBacktestRun);
}

export async function recordBacktestRun(
  userId: string,
  payload: RecordBacktestRunInput,
  db: AppDb = getDb(),
): Promise<WorkspaceBacktestRun> {
  const uid = assertNonEmptyUserId(userId);
  const symbol = normalizeSymbol(payload.symbol);
  const timeframe = payload.timeframe?.trim();
  if (!timeframe) {
    throw new WorkspaceValidationError('Backtest timeframe is required.', 'INVALID_TIMEFRAME');
  }

  const strategyId = payload.strategyId?.trim() || null;

  // Prevent cross-tenant foreign-key association if a strategyId is supplied
  if (strategyId) {
    const [ownedStrategy] = await db
      .select({ id: strategyScripts.id })
      .from(strategyScripts)
      .where(and(eq(strategyScripts.id, strategyId), eq(strategyScripts.userId, uid)))
      .limit(1);

    if (!ownedStrategy) {
      throw new WorkspaceNotFoundError('Referenced strategy script not found.');
    }
  }

  const [created] = await db
    .insert(backtestRuns)
    .values({
      userId: uid,
      strategyId,
      symbol,
      timeframe,
      params: payload.params ?? {},
      metrics: payload.metrics ?? {},
      trades: payload.trades ?? [],
      equityCurve: payload.equityCurve ?? [],
      zeroLookaheadPassed: payload.zeroLookaheadPassed ?? true,
    })
    .returning();

  return mapBacktestRun(created);
}
