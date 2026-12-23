import { sseConnections } from '../observability/metrics.js';
import { Router } from 'express';
import { z } from 'zod';
import type { CacheBus } from '../cache/redisBus.js';
import type { AppDb } from '../db/client.js';
import type { MarketFeedHub } from '../market/feedHub.js';
import { requireAuth, type AuthenticatedRequest } from '../middleware/auth.js';
import {
  DEFAULT_OHLCV_LIMIT,
  DEFAULT_ULTRA_LIMIT,
  MAX_OHLCV_BARS,
  MAX_ULTRA_BARS,
  UnknownSymbolError,
  getMarketHeatmapLive,
  getMarketStatusSummary,
  getOHLCVBars,
  getSymbolDetailsLive,
  getUltraOHLCVBars,
  isValidAssetClass,
  isValidTimeframe,
  listSymbolsLive,
} from '../services/marketData.js';
import { createMarketStreamSession } from '../services/marketStream.js';

export const marketRouter = Router();

// All market routes require an authenticated session
marketRouter.use(requireAuth);

const MAX_CONCURRENT_STREAMS_PER_USER = 8;

interface ActiveUserStreamHandle {
  userId: string;
  close: () => void;
}

const activeUserStreams = new Map<string, Set<ActiveUserStreamHandle>>();

export function closeUserMarketStreams(userId: string): void {
  const handles = activeUserStreams.get(userId);
  if (!handles) return;
  for (const handle of Array.from(handles)) {
    handle.close();
  }
  activeUserStreams.delete(userId);
}

export function closeAllTrackedUserMarketStreams(): void {
  for (const userId of Array.from(activeUserStreams.keys())) {
    closeUserMarketStreams(userId);
  }
}

export function getActiveStreamCountForUser(userId: string): number {
  return activeUserStreams.get(userId)?.size ?? 0;
}

function getRequestHub(req: AuthenticatedRequest): MarketFeedHub | undefined {
  return req.app.locals.marketFeedHub as MarketFeedHub | undefined;
}

function getRequestCacheBus(req: AuthenticatedRequest): CacheBus | undefined {
  return req.app.locals.cacheBus as CacheBus | undefined;
}

function getRequestDb(req: AuthenticatedRequest): AppDb | undefined {
  return req.app.locals.db as AppDb | undefined;
}

function parseBooleanFlag(
  raw: unknown,
  paramName: string,
): { ok: true; value: boolean | undefined } | { ok: false; message: string } {
  if (raw === undefined || raw === '') return { ok: true, value: undefined };
  if (typeof raw !== 'string') {
    return {
      ok: false,
      message: `Query parameter "${paramName}" must be a single boolean string.`,
    };
  }
  if (raw === 'true' || raw === '1') return { ok: true, value: true };
  if (raw === 'false' || raw === '0') return { ok: true, value: false };
  return {
    ok: false,
    message: `Invalid ${paramName} flag "${raw}". Expected true, false, 1, or 0.`,
  };
}

const singleStringSchema = z.string().max(128);
const watchlistStringSchema = z.string().max(1024);

marketRouter.get('/status', (req: AuthenticatedRequest, res, next) => {
  try {
    const status = getMarketStatusSummary(getRequestHub(req));
    res.json(status);
  } catch (err) {
    next(err);
  }
});

marketRouter.get('/symbols', async (req: AuthenticatedRequest, res, next) => {
  try {
    const userId = req.auth!.user.id;
    const { q, assetClass, live, refresh } = req.query;
    if (q !== undefined && !singleStringSchema.safeParse(q).success) {
      res.status(400).json({ ok: false, error: 'INVALID_QUERY_PARAM', message: 'Invalid q param.' });
      return;
    }
    if (assetClass !== undefined && !singleStringSchema.safeParse(assetClass).success) {
      res
        .status(400)
        .json({ ok: false, error: 'INVALID_QUERY_PARAM', message: 'Invalid assetClass param.' });
      return;
    }
    const parsedLive = parseBooleanFlag(live, 'live');
    if (!parsedLive.ok) {
      res.status(400).json({ ok: false, error: 'INVALID_LIVE_PARAM', message: parsedLive.message });
      return;
    }
    const parsedRefresh = parseBooleanFlag(refresh, 'refresh');
    if (!parsedRefresh.ok) {
      res
        .status(400)
        .json({ ok: false, error: 'INVALID_QUERY_PARAM', message: parsedRefresh.message });
      return;
    }
    const targetAssetClass = typeof assetClass === 'string' && assetClass !== '' ? assetClass : 'all';
    if (!isValidAssetClass(targetAssetClass)) {
      res.status(400).json({
        ok: false,
        error: 'INVALID_ASSET_CLASS',
        message: `Invalid assetClass "${String(assetClass)}".`,
      });
      return;
    }
    const result = await listSymbolsLive({
      q: typeof q === 'string' ? q : undefined,
      assetClass: targetAssetClass,
      live: parsedLive.value,
      bypassCache: parsedRefresh.value === true,
      userId,
      hub: getRequestHub(req),
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

marketRouter.get('/heatmap', async (req: AuthenticatedRequest, res, next) => {
  try {
    const userId = req.auth!.user.id;
    const { assetClass, live, refresh } = req.query;
    if (assetClass !== undefined && !singleStringSchema.safeParse(assetClass).success) {
      res
        .status(400)
        .json({ ok: false, error: 'INVALID_QUERY_PARAM', message: 'Invalid assetClass param.' });
      return;
    }
    const parsedLive = parseBooleanFlag(live, 'live');
    if (!parsedLive.ok) {
      res.status(400).json({ ok: false, error: 'INVALID_LIVE_PARAM', message: parsedLive.message });
      return;
    }
    const parsedRefresh = parseBooleanFlag(refresh, 'refresh');
    if (!parsedRefresh.ok) {
      res
        .status(400)
        .json({ ok: false, error: 'INVALID_QUERY_PARAM', message: parsedRefresh.message });
      return;
    }
    const targetAssetClass = typeof assetClass === 'string' && assetClass !== '' ? assetClass : 'all';
    if (!isValidAssetClass(targetAssetClass)) {
      res.status(400).json({
        ok: false,
        error: 'INVALID_ASSET_CLASS',
        message: `Invalid assetClass "${String(assetClass)}".`,
      });
      return;
    }
    const snapshot = await getMarketHeatmapLive(
      {
        assetClass: targetAssetClass,
        live: parsedLive.value,
        bypassCache: parsedRefresh.value === true,
        userId,
        hub: getRequestHub(req),
        cacheBus: getRequestCacheBus(req),
        db: getRequestDb(req),
      },
      userId,
    );
    res.json(snapshot);
  } catch (err) {
    next(err);
  }
});

marketRouter.get('/ohlcv', async (req: AuthenticatedRequest, res, next) => {
  try {
    const userId = req.auth!.user.id;
    const { symbol, timeframe = '1D', limit, live, refresh } = req.query;
    if (typeof symbol !== 'string' || symbol.trim() === '' || symbol.length > 32) {
      res.status(400).json({ ok: false, error: 'MISSING_SYMBOL', message: 'symbol is required.' });
      return;
    }
    if (typeof timeframe !== 'string' || !isValidTimeframe(timeframe)) {
      res.status(400).json({
        ok: false,
        error: 'INVALID_TIMEFRAME',
        message: `Invalid timeframe "${String(timeframe)}".`,
      });
      return;
    }
    const parsedLive = parseBooleanFlag(live, 'live');
    if (!parsedLive.ok) {
      res.status(400).json({ ok: false, error: 'INVALID_LIVE_PARAM', message: parsedLive.message });
      return;
    }
    const parsedRefresh = parseBooleanFlag(refresh, 'refresh');
    if (!parsedRefresh.ok) {
      res
        .status(400)
        .json({ ok: false, error: 'INVALID_QUERY_PARAM', message: parsedRefresh.message });
      return;
    }
    let parsedLimit = DEFAULT_OHLCV_LIMIT;
    if (typeof limit === 'string' && limit !== '') {
      const n = Number(limit);
      if (!Number.isInteger(n) || n < 1 || n > MAX_OHLCV_BARS) {
        res.status(400).json({
          ok: false,
          error: 'INVALID_LIMIT',
          message: `limit must be between 1 and ${MAX_OHLCV_BARS}.`,
        });
        return;
      }
      parsedLimit = n;
    }
    const result = await getOHLCVBars({
      symbol,
      timeframe,
      limit: parsedLimit,
      live: parsedLive.value,
      bypassCache: parsedRefresh.value === true,
      userId,
      hub: getRequestHub(req),
    });
    res.json(result);
  } catch (err) {
    if (err instanceof UnknownSymbolError) {
      res.status(404).json({ ok: false, error: 'UNKNOWN_SYMBOL', message: err.message });
      return;
    }
    next(err);
  }
});

marketRouter.get('/history', async (req: AuthenticatedRequest, res, next) => {
  try {
    const userId = req.auth!.user.id;
    const { symbol, timeframe = '1D', limit, before, from, to, live, refresh } = req.query;
    if (typeof symbol !== 'string' || symbol.trim() === '' || symbol.length > 32) {
      res.status(400).json({ ok: false, error: 'MISSING_SYMBOL', message: 'symbol is required.' });
      return;
    }
    if (typeof timeframe !== 'string' || !isValidTimeframe(timeframe)) {
      res.status(400).json({ ok: false, error: 'INVALID_TIMEFRAME', message: 'Invalid timeframe.' });
      return;
    }
    const parsedLive = parseBooleanFlag(live, 'live');
    if (!parsedLive.ok) {
      res.status(400).json({ ok: false, error: 'INVALID_LIVE_PARAM', message: parsedLive.message });
      return;
    }
    const parsedRefresh = parseBooleanFlag(refresh, 'refresh');
    if (!parsedRefresh.ok) {
      res
        .status(400)
        .json({ ok: false, error: 'INVALID_QUERY_PARAM', message: parsedRefresh.message });
      return;
    }
    let parsedLimit = DEFAULT_ULTRA_LIMIT;
    if (typeof limit === 'string' && limit !== '') {
      const n = Number(limit);
      if (!Number.isInteger(n) || n < 1 || n > MAX_ULTRA_BARS) {
        res.status(400).json({
          ok: false,
          error: 'INVALID_LIMIT',
          message: `limit must be between 1 and ${MAX_ULTRA_BARS}.`,
        });
        return;
      }
      parsedLimit = n;
    }
    const beforeNum = typeof before === 'string' && before !== '' ? Number(before) : undefined;
    const fromNum = typeof from === 'string' && from !== '' ? Number(from) : undefined;
    const toNum = typeof to === 'string' && to !== '' ? Number(to) : undefined;
    for (const [name, v] of [['before', beforeNum], ['from', fromNum], ['to', toNum]] as const) {
      if (v !== undefined && !Number.isFinite(v)) {
        res.status(400).json({ ok: false, error: 'INVALID_QUERY_PARAM', message: `${name} must be a number.` });
        return;
      }
    }
    const result = await getUltraOHLCVBars({
      symbol,
      timeframe,
      limit: parsedLimit,
      before: Number.isFinite(beforeNum) ? beforeNum : undefined,
      fromTime: Number.isFinite(fromNum) ? fromNum : undefined,
      toTime: Number.isFinite(toNum) ? toNum : undefined,
      live: parsedLive.value,
      bypassCache: parsedRefresh.value === true,
      userId,
      hub: getRequestHub(req),
    });
    res.json(result);
  } catch (err) {
    if (err instanceof UnknownSymbolError) {
      res.status(404).json({ ok: false, error: 'UNKNOWN_SYMBOL', message: err.message });
      return;
    }
    next(err);
  }
});

marketRouter.get('/details', async (req: AuthenticatedRequest, res, next) => {
  try {
    const userId = req.auth!.user.id;
    const { symbol, live, refresh } = req.query;
    if (typeof symbol !== 'string' || symbol.trim() === '' || symbol.length > 32) {
      res.status(400).json({ ok: false, error: 'MISSING_SYMBOL', message: 'symbol is required.' });
      return;
    }
    const parsedLive = parseBooleanFlag(live, 'live');
    if (!parsedLive.ok) {
      res.status(400).json({ ok: false, error: 'INVALID_LIVE_PARAM', message: parsedLive.message });
      return;
    }
    const parsedRefresh = parseBooleanFlag(refresh, 'refresh');
    if (!parsedRefresh.ok) {
      res
        .status(400)
        .json({ ok: false, error: 'INVALID_QUERY_PARAM', message: parsedRefresh.message });
      return;
    }
    const details = await getSymbolDetailsLive(symbol, {
      live: parsedLive.value,
      bypassCache: parsedRefresh.value === true,
      userId,
      hub: getRequestHub(req),
    });
    if (!details) {
      res.status(404).json({
        ok: false,
        error: 'UNKNOWN_SYMBOL',
        message: `Symbol "${symbol}" was not found.`,
      });
      return;
    }
    res.json(details);
  } catch (err) {
    next(err);
  }
});

marketRouter.get('/stream', (req: AuthenticatedRequest, res) => {
  const userId = req.auth!.user.id;
  const { symbol, timeframe = '1D', watchlist } = req.query;

  if (typeof symbol !== 'string' || symbol.trim() === '' || symbol.length > 32) {
    res.status(400).json({ ok: false, error: 'MISSING_SYMBOL', message: 'symbol is required.' });
    return;
  }
  if (typeof timeframe !== 'string' || !isValidTimeframe(timeframe)) {
    res.status(400).json({ ok: false, error: 'INVALID_TIMEFRAME', message: 'Invalid timeframe.' });
    return;
  }
  if (watchlist !== undefined && !watchlistStringSchema.safeParse(watchlist).success) {
    res
      .status(400)
      .json({ ok: false, error: 'INVALID_QUERY_PARAM', message: 'Invalid watchlist param.' });
    return;
  }

  const watchlistItems =
    typeof watchlist === 'string' && watchlist.trim() !== ''
      ? watchlist
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 30)
      : [];

  // Enforce per-user SSE stream ownership & concurrency cap (evict oldest if cap exceeded)
  let userSet = activeUserStreams.get(userId);
  if (!userSet) {
    userSet = new Set();
    activeUserStreams.set(userId, userSet);
  }
  while (userSet.size >= MAX_CONCURRENT_STREAMS_PER_USER) {
    const oldest = userSet.values().next().value as ActiveUserStreamHandle | undefined;
    if (!oldest) break;
    oldest.close();
  }

  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  let closed = false;
  const writeEvent = (eventName: string, payload: unknown) => {
    if (closed || res.writableEnded) return;
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  res.write(': connected\n\n');

  const session = createMarketStreamSession({
    symbol,
    timeframe,
    watchlist: watchlistItems,
    userId,
    hub: getRequestHub(req),
    cacheBus: getRequestCacheBus(req),
    onStatus: (statusEv) => writeEvent('status', statusEv),
    onBar: (barEv) => writeEvent('bar', barEv),
    onQuote: (quoteEv) => writeEvent('quote', quoteEv),
  });

  const heartbeat = setInterval(() => {
    if (!closed && !res.writableEnded) {
      res.write(': heartbeat\n\n');
    }
  }, 15_000);
  heartbeat.unref?.();

  let handle: ActiveUserStreamHandle;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    sseConnections.dec({ stream: 'market' });
    clearInterval(heartbeat);
    session.close();
    const currentSet = activeUserStreams.get(userId);
    if (currentSet) {
      currentSet.delete(handle);
      if (currentSet.size === 0) {
        activeUserStreams.delete(userId);
      }
    }
    if (!res.writableEnded) {
      res.end();
    }
  };

  handle = { userId, close: cleanup };
  userSet.add(handle);
  sseConnections.inc({ stream: 'market' });

  req.on('close', cleanup);
  res.on('close', cleanup);
});
