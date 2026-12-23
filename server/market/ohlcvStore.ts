import { and, asc, desc, eq, gte, lt, lte, max, min, sql } from 'drizzle-orm';
import type {
  CanonicalBar,
  RollingVolatilityResult,
} from '../../shared/marketDataTypes.js';
import { getDb, type AppDb } from '../db/client.js';
import { ohlcvBars } from '../db/schema.js';
import { getInstrumentSpec, normalizeSymbol } from './catalog.js';

const UPSERT_CHUNK_SIZE = 500;
const DEFAULT_QUERY_LIMIT = 500;
const MAX_QUERY_LIMIT = 40_000;
const MIN_VOL_SAMPLE_BARS = 5;
const TARGET_VOL_DAILY_BARS = 31; // 31 daily closes yield 30 log returns

export interface QueryOhlcvOptions {
  limit?: number;
  /** Exclusive upper bound (UTC Unix seconds) for left-scroll / Bar Replay cursor pagination. */
  before?: number;
  /** Inclusive lower bound (UTC Unix seconds). */
  from?: number;
  /** Inclusive upper bound (UTC Unix seconds). */
  to?: number;
}

export interface QueryOhlcvResult {
  bars: CanonicalBar[];
  totalBars: number;
  earliestTime: number | null;
  latestTime: number | null;
  hasMoreBefore: boolean;
  latestSource: string | null;
}

function canonicalKey(symbol: string): string {
  return normalizeSymbol(symbol) ?? symbol.trim().toUpperCase();
}

function sanitizeBar(bar: CanonicalBar): CanonicalBar | null {
  const time = Math.floor(bar.time);
  const { open, high, low, close } = bar;
  const volume = Number.isFinite(bar.volume) ? Math.max(0, bar.volume) : 0;

  if (
    !Number.isFinite(time) ||
    time <= 0 ||
    !Number.isFinite(open) ||
    !Number.isFinite(high) ||
    !Number.isFinite(low) ||
    !Number.isFinite(close) ||
    open <= 0 ||
    high <= 0 ||
    low <= 0 ||
    close <= 0
  ) {
    return null;
  }

  return {
    time,
    open,
    high: Math.max(high, open, close),
    low: Math.min(low, open, close),
    close,
    volume,
  };
}

/**
 * Idempotently batch-upserts OHLCV candles into PostgreSQL `ohlcv_bars`
 * keyed by `(symbol, timeframe, timestamp)`.
 */
export async function upsertOhlcvBars(
  symbol: string,
  timeframe: string,
  bars: readonly CanonicalBar[],
  source: string,
  db: AppDb = getDb(),
): Promise<number> {
  if (!bars || bars.length === 0) return 0;

  const normalizedSymbol = canonicalKey(symbol);
  const deduped = new Map<number, CanonicalBar>();
  for (const raw of bars) {
    const clean = sanitizeBar(raw);
    if (clean) {
      deduped.set(clean.time, clean);
    }
  }

  if (deduped.size === 0) return 0;

  const sorted = Array.from(deduped.values()).sort((a, b) => a.time - b.time);
  const cleanSource = source.trim() || 'live';

  for (let offset = 0; offset < sorted.length; offset += UPSERT_CHUNK_SIZE) {
    const chunk = sorted.slice(offset, offset + UPSERT_CHUNK_SIZE);
    await db
      .insert(ohlcvBars)
      .values(
        chunk.map((bar) => ({
          symbol: normalizedSymbol,
          timeframe,
          timestamp: bar.time,
          open: bar.open,
          high: bar.high,
          low: bar.low,
          close: bar.close,
          volume: bar.volume,
          source: cleanSource,
        })),
      )
      .onConflictDoUpdate({
        target: [ohlcvBars.symbol, ohlcvBars.timeframe, ohlcvBars.timestamp],
        set: {
          open: sql`excluded.open`,
          high: sql`excluded.high`,
          low: sql`excluded.low`,
          close: sql`excluded.close`,
          volume: sql`excluded.volume`,
          source: sql`excluded.source`,
        },
      });
  }

  return sorted.length;
}

/**
 * Queries persisted OHLCV bars for fast chart history loading, infinite left-scroll,
 * and deterministic Bar Replay (`before`, `from`, `to`, `limit`).
 */
export async function queryOhlcvBars(
  symbol: string,
  timeframe: string,
  opts: QueryOhlcvOptions = {},
  db: AppDb = getDb(),
): Promise<QueryOhlcvResult> {
  const normalizedSymbol = canonicalKey(symbol);
  const rawLimit = opts.limit ?? DEFAULT_QUERY_LIMIT;
  const limit = Math.max(
    1,
    Math.min(MAX_QUERY_LIMIT, Math.floor(Number.isFinite(rawLimit) ? rawLimit : DEFAULT_QUERY_LIMIT)),
  );

  const conditions = [
    eq(ohlcvBars.symbol, normalizedSymbol),
    eq(ohlcvBars.timeframe, timeframe),
  ];

  if (opts.before !== undefined && Number.isFinite(opts.before)) {
    conditions.push(lt(ohlcvBars.timestamp, Math.floor(opts.before)));
  }
  if (opts.from !== undefined && Number.isFinite(opts.from)) {
    conditions.push(gte(ohlcvBars.timestamp, Math.floor(opts.from)));
  }
  if (opts.to !== undefined && Number.isFinite(opts.to)) {
    conditions.push(lte(ohlcvBars.timestamp, Math.floor(opts.to)));
  }

  // Query newest-first with +1 lookahead so left-scroll knows immediately whether older bars exist
  const rowsDesc = await db
    .select({
      timestamp: ohlcvBars.timestamp,
      open: ohlcvBars.open,
      high: ohlcvBars.high,
      low: ohlcvBars.low,
      close: ohlcvBars.close,
      volume: ohlcvBars.volume,
      source: ohlcvBars.source,
    })
    .from(ohlcvBars)
    .where(and(...conditions))
    .orderBy(desc(ohlcvBars.timestamp))
    .limit(limit + 1);

  const hasExtraInQuery = rowsDesc.length > limit;
  const pageDesc = hasExtraInQuery ? rowsDesc.slice(0, limit) : rowsDesc;
  const latestSource = pageDesc[0]?.source ?? null;

  const bars: CanonicalBar[] = pageDesc
    .reverse()
    .map((r) => ({
      time: Number(r.timestamp),
      open: r.open,
      high: r.high,
      low: r.low,
      close: r.close,
      volume: r.volume,
    }));

  const earliestTime = bars.length > 0 ? bars[0].time : null;
  const latestTime = bars.length > 0 ? bars[bars.length - 1].time : null;

  let hasMoreBefore = hasExtraInQuery;
  // When `from` filters out older rows in Postgres, check if the full series has earlier history
  if (!hasMoreBefore && earliestTime !== null && opts.from !== undefined) {
    const [bounds] = await db
      .select({ minTs: min(ohlcvBars.timestamp) })
      .from(ohlcvBars)
      .where(and(eq(ohlcvBars.symbol, normalizedSymbol), eq(ohlcvBars.timeframe, timeframe)));
    if (bounds?.minTs !== null && bounds?.minTs !== undefined) {
      hasMoreBefore = Number(bounds.minTs) < earliestTime;
    }
  }

  return {
    bars,
    totalBars: bars.length,
    earliestTime,
    latestTime,
    hasMoreBefore,
    latestSource,
  };
}

/**
 * Computes real 30-day rolling realized volatility from stored daily (`1D`) OHLCV bars
 * using sample standard deviation of log returns `ln(close_t / close_{t-1})`.
 *
 * NEVER fabricates a volatility number when fewer than 5 daily bars exist.
 */
export async function computeRolling30dRealizedVol(
  symbol: string,
  db: AppDb = getDb(),
): Promise<RollingVolatilityResult> {
  const normalizedSymbol = canonicalKey(symbol);

  const rowsDesc = await db
    .select({
      timestamp: ohlcvBars.timestamp,
      close: ohlcvBars.close,
    })
    .from(ohlcvBars)
    .where(and(eq(ohlcvBars.symbol, normalizedSymbol), eq(ohlcvBars.timeframe, '1D')))
    .orderBy(desc(ohlcvBars.timestamp))
    .limit(TARGET_VOL_DAILY_BARS);

  const ordered = rowsDesc.reverse();

  if (ordered.length < MIN_VOL_SAMPLE_BARS) {
    return {
      dailyVolPct: 0,
      annualizedVolPct: 0,
      sampleDays: ordered.length,
      source: 'insufficient_history',
    };
  }

  const logReturns: number[] = [];
  for (let i = 1; i < ordered.length; i += 1) {
    const prev = ordered[i - 1].close;
    const curr = ordered[i].close;
    if (Number.isFinite(prev) && Number.isFinite(curr) && prev > 0 && curr > 0) {
      logReturns.push(Math.log(curr / prev));
    }
  }

  if (logReturns.length < MIN_VOL_SAMPLE_BARS - 1) {
    return {
      dailyVolPct: 0,
      annualizedVolPct: 0,
      sampleDays: ordered.length,
      source: 'insufficient_history',
    };
  }

  const n = logReturns.length;
  const mean = logReturns.reduce((acc, r) => acc + r, 0) / n;
  const variance =
    logReturns.reduce((acc, r) => acc + (r - mean) * (r - mean), 0) / (n - 1);
  const dailyStdDev = Math.sqrt(Math.max(0, variance));

  const spec = getInstrumentSpec(normalizedSymbol);
  const tradingDaysPerYear = spec?.session.is24x7 ? 365 : 252;

  return {
    dailyVolPct: Number((dailyStdDev * 100).toFixed(4)),
    annualizedVolPct: Number((dailyStdDev * Math.sqrt(tradingDaysPerYear) * 100).toFixed(4)),
    sampleDays: ordered.length,
    source: 'rolling_30d',
  };
}

/** Convenience helper to retrieve the earliest & latest stored bars for diagnostics/replay. */
export async function getStoredSeriesBounds(
  symbol: string,
  timeframe: string,
  db: AppDb = getDb(),
): Promise<{ earliestTime: number | null; latestTime: number | null; count: number }> {
  const normalizedSymbol = canonicalKey(symbol);
  const rows = await db
    .select({ timestamp: ohlcvBars.timestamp })
    .from(ohlcvBars)
    .where(and(eq(ohlcvBars.symbol, normalizedSymbol), eq(ohlcvBars.timeframe, timeframe)))
    .orderBy(asc(ohlcvBars.timestamp));

  if (rows.length === 0) {
    return { earliestTime: null, latestTime: null, count: 0 };
  }
  return {
    earliestTime: Number(rows[0].timestamp),
    latestTime: Number(rows[rows.length - 1].timestamp),
    count: rows.length,
  };
}

/** Latest persisted bar time (UTC seconds) per timeframe for a symbol; used to size reconnect gap-fills. */
export async function getLatestBarTimes(
  symbol: string,
  db: AppDb = getDb(),
): Promise<Array<{ timeframe: string; latest: number }>> {
  const rows = await db
    .select({ timeframe: ohlcvBars.timeframe, latest: max(ohlcvBars.timestamp) })
    .from(ohlcvBars)
    .where(eq(ohlcvBars.symbol, canonicalKey(symbol)))
    .groupBy(ohlcvBars.timeframe);
  return rows.flatMap((r) => (r.latest === null ? [] : [{ timeframe: r.timeframe, latest: Number(r.latest) }]));
}
