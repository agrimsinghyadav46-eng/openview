import type {
  FeedStatus,
  LiveBarTickEvent,
  LiveQuoteTickEvent,
  LiveStreamStatusEvent,
  MarketStreamStatus,
  ProviderFeedHealth,
  Timeframe,
} from '../../shared/types';
import { notifyUnauthorized } from './apiClient';

export interface MarketStreamFeedStatusPayload {
  feedStatus: FeedStatus;
  symbol?: string;
  provider?: string;
  reason?: string;
  staleSince?: number | null;
  providerHealth?: ProviderFeedHealth[];
  singleProviderHealth?: ProviderFeedHealth;
  updatedAt: number;
}

export type MarketStreamFeedStatusListener = (payload: MarketStreamFeedStatusPayload) => void;

const feedStatusListeners = new Set<MarketStreamFeedStatusListener>();

export function onMarketStreamFeedStatus(
  listener: MarketStreamFeedStatusListener,
): () => void {
  feedStatusListeners.add(listener);
  return () => {
    feedStatusListeners.delete(listener);
  };
}

function emitFeedStatus(payload: MarketStreamFeedStatusPayload): void {
  for (const listener of feedStatusListeners) {
    try {
      listener(payload);
    } catch {
      // Never allow listener failures to interrupt SSE processing
    }
  }
}

function isFeedStatus(value: unknown): value is FeedStatus {
  return (
    value === 'live' ||
    value === 'delayed' ||
    value === 'reconnecting' ||
    value === 'unavailable'
  );
}

export interface MarketStreamSubscriptionOptions {
  symbol: string;
  timeframe: Timeframe;
  watchlist: string[];
  onStatus: (status: MarketStreamStatus, ev?: LiveStreamStatusEvent) => void;
  onFeedStatus?: (payload: MarketStreamFeedStatusPayload) => void;
  onBar: (ev: LiveBarTickEvent) => void;
  onQuote: (ev: LiveQuoteTickEvent) => void;
  onUnauthorized?: () => void;
}

const MAX_CONSECUTIVE_STREAM_ERRORS = 4;

export function subscribeMarketStream(
  options: MarketStreamSubscriptionOptions,
): () => void {
  if (typeof globalThis.EventSource === 'undefined') {
    return () => {};
  }

  const qs = new URLSearchParams({
    symbol: options.symbol,
    timeframe: options.timeframe,
  });
  if (options.watchlist.length > 0) {
    qs.set('watchlist', options.watchlist.join(','));
  }

  const streamUrl = `/api/market/stream?${qs.toString()}`;
  let closed = false;
  let consecutiveErrors = 0;
  let authCheckInFlight = false;
  let lastAuthCheckAt = 0;

  options.onStatus('connecting');

  const es = new globalThis.EventSource(streamUrl, { withCredentials: true });

  const stopStream = (emitUnavailable: boolean) => {
    if (closed) return;
    closed = true;
    es.close();
    options.onStatus('disconnected');
    if (emitUnavailable) {
      const payload: MarketStreamFeedStatusPayload = {
        feedStatus: 'unavailable',
        symbol: options.symbol,
        reason: 'Live market data stream disconnected.',
        updatedAt: Date.now(),
      };
      options.onFeedStatus?.(payload);
      emitFeedStatus(payload);
    }
  };

  const verifySessionAfterError = () => {
    if (closed || authCheckInFlight) return;
    const now = Date.now();
    if (now - lastAuthCheckAt < 3000) return;
    if (typeof globalThis.fetch !== 'function') return;

    authCheckInFlight = true;
    lastAuthCheckAt = now;

    void globalThis
      .fetch('/api/auth/me', { credentials: 'include' })
      .then(async (res) => {
        if (closed) return;
        if (res.status === 401) {
          stopStream(false);
          options.onUnauthorized?.();
          notifyUnauthorized({ url: streamUrl, status: 401, code: 'UNAUTHORIZED' });
          return;
        }
        if (res.ok) {
          const data = (await res.json().catch(() => null)) as {
            authenticated?: boolean;
          } | null;
          if (data && data.authenticated === false) {
            stopStream(false);
            options.onUnauthorized?.();
            notifyUnauthorized({ url: streamUrl, status: 401, code: 'UNAUTHORIZED' });
          }
        }
      })
      .catch(() => {
        // Transient network offline error; let standard retry cap apply
      })
      .finally(() => {
        authCheckInFlight = false;
      });
  };

  es.addEventListener('open', () => {
    if (closed) return;
    consecutiveErrors = 0;
  });

  es.addEventListener('status', (ev) => {
    if (closed) return;
    consecutiveErrors = 0;
    try {
      const parsed = JSON.parse((ev as MessageEvent<string>).data) as LiveStreamStatusEvent;
      const resolvedFeedStatus: FeedStatus = isFeedStatus(parsed.status)
        ? parsed.status
        : isFeedStatus(parsed.feedStatus)
          ? parsed.feedStatus
          : parsed.connected
            ? 'live'
            : 'reconnecting';

      options.onStatus(resolvedFeedStatus, parsed);

      const rawHealth = (parsed as { providerHealth?: unknown }).providerHealth;
      const providerHealth = Array.isArray(rawHealth)
        ? (rawHealth as ProviderFeedHealth[])
        : undefined;
      const singleProviderHealth =
        !Array.isArray(rawHealth) &&
        rawHealth &&
        typeof rawHealth === 'object' &&
        'provider' in rawHealth
          ? (rawHealth as ProviderFeedHealth)
          : undefined;

      const payload: MarketStreamFeedStatusPayload = {
        feedStatus: resolvedFeedStatus,
        symbol: parsed.symbol,
        provider: parsed.provider ?? parsed.feedProvider,
        reason: parsed.reason ?? parsed.feedReason,
        staleSince: parsed.staleSince ?? null,
        providerHealth,
        singleProviderHealth,
        updatedAt:
          typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
            ? parsed.updatedAt
            : Date.now(),
      };
      options.onFeedStatus?.(payload);
      emitFeedStatus(payload);
    } catch {
      // Ignore malformed status event
    }
  });

  es.addEventListener('bar', (ev) => {
    if (closed) return;
    consecutiveErrors = 0;
    try {
      const parsed = JSON.parse((ev as MessageEvent<string>).data) as LiveBarTickEvent;
      options.onBar(parsed);
    } catch {
      // Ignore malformed bar tick
    }
  });

  es.addEventListener('quote', (ev) => {
    if (closed) return;
    consecutiveErrors = 0;
    try {
      const parsed = JSON.parse((ev as MessageEvent<string>).data) as LiveQuoteTickEvent;
      options.onQuote(parsed);
    } catch {
      // Ignore malformed quote tick
    }
  });

  es.addEventListener('error', () => {
    if (closed) return;
    consecutiveErrors += 1;

    // Immediately verify whether the failure was caused by an expired/missing session
    verifySessionAfterError();

    // If the browser permanently closed the EventSource (e.g. HTTP 401/403 non-SSE response)
    // or consecutive errors hit the retry ceiling, halt reconnection to prevent request spam.
    if (
      es.readyState === globalThis.EventSource.CLOSED ||
      consecutiveErrors >= MAX_CONSECUTIVE_STREAM_ERRORS
    ) {
      stopStream(true);
      return;
    }

    options.onStatus('reconnecting');
    const payload: MarketStreamFeedStatusPayload = {
      feedStatus: 'reconnecting',
      symbol: options.symbol,
      reason: 'Reconnecting to live market stream…',
      updatedAt: Date.now(),
    };
    options.onFeedStatus?.(payload);
    emitFeedStatus(payload);
  });

  return () => {
    stopStream(false);
  };
}
