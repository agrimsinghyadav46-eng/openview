import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, Plug, RefreshCw } from 'lucide-react';
import type {
  AssetClass,
  CircuitState,
  FeedProviderId,
  FeedStatus,
  ProviderFeedHealth,
} from '../../../shared/types';
import { useWorkspaceStore } from '../../state/workspaceStore';

interface ProviderMeta {
  id: FeedProviderId;
  label: string;
  defaultAssets: AssetClass[];
  publicFeed?: boolean;
}

const CANONICAL_PROVIDERS: readonly ProviderMeta[] = [
  { id: 'binance', label: 'Binance', defaultAssets: ['crypto'], publicFeed: true },
  { id: 'alpaca', label: 'Alpaca', defaultAssets: ['stocks', 'crypto'] },
  { id: 'polygon', label: 'Polygon', defaultAssets: ['stocks', 'indices', 'forex', 'metals'] },
  { id: 'twelvedata', label: 'TwelveData', defaultAssets: ['stocks', 'indices', 'forex', 'metals'] },
  { id: 'finnhub', label: 'Finnhub', defaultAssets: ['stocks', 'indices', 'forex'] },
  { id: 'oanda', label: 'OANDA', defaultAssets: ['forex', 'metals'] },
];

const ASSET_LABELS: Record<AssetClass, string> = {
  stocks: 'Equities',
  crypto: 'Crypto',
  indices: 'Indices',
  forex: 'FX',
  metals: 'Metals',
};

const PROVIDER_LABELS: Record<string, string> = {
  binance: 'Binance',
  alpaca: 'Alpaca',
  polygon: 'Polygon',
  twelvedata: 'TwelveData',
  finnhub: 'Finnhub',
  oanda: 'OANDA',
};

function formatTickAge(lastTickAt: number | null, nowMs: number): string {
  if (!lastTickAt || !Number.isFinite(lastTickAt) || lastTickAt <= 0) {
    return 'No ticks';
  }
  const diffSec = Math.max(0, Math.floor((nowMs - lastTickAt) / 1000));
  if (diffSec < 5) return 'Just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ${diffSec % 60}s ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ${mins % 60}m ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function formatClock(tsMs: number | null): string | null {
  if (!tsMs || !Number.isFinite(tsMs) || tsMs <= 0) return null;
  try {
    return new Date(tsMs).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  } catch {
    return null;
  }
}

function getStatusVisual(status: FeedStatus): {
  label: string;
  shortLabel: string;
  dotClass: string;
  textClass: string;
} {
  switch (status) {
    case 'live':
      return {
        label: 'Live',
        shortLabel: 'Live',
        dotClass: 'bg-[var(--tv-bull)]',
        textClass: 'text-[var(--tv-text-primary)]',
      };
    case 'delayed':
      return {
        label: 'Delayed',
        shortLabel: 'Delayed',
        dotClass: 'bg-[var(--tv-accent)]',
        textClass: 'text-[var(--tv-text-primary)]',
      };
    case 'reconnecting':
      return {
        label: 'Reconnecting',
        shortLabel: 'Reconnecting',
        dotClass: 'bg-[var(--tv-accent)] animate-pulse',
        textClass: 'text-[var(--tv-text-secondary)]',
      };
    case 'unavailable':
    default:
      return {
        label: 'Feed Unavailable',
        shortLabel: 'Unavailable',
        dotClass: 'bg-[var(--tv-bear)]',
        textClass: 'text-[var(--tv-text-secondary)]',
      };
  }
}

function getCircuitBadge(state: CircuitState): { label: string; className: string } {
  switch (state) {
    case 'open':
      return {
        label: 'open',
        className: 'text-[var(--tv-bear)] border-[var(--tv-bear)]/35 bg-[var(--tv-bear)]/10',
      };
    case 'half_open':
      return {
        label: 'half_open',
        className: 'text-[var(--tv-accent)] border-[var(--tv-accent)]/35 bg-[var(--tv-accent)]/10',
      };
    case 'closed':
    default:
      return {
        label: 'closed',
        className: 'text-[var(--tv-text-muted)] border-[var(--tv-border)] bg-[var(--tv-bg-canvas)]/60',
      };
  }
}

export function FeedStatusPill() {
  const symbol = useWorkspaceStore((s) => s.symbol);
  const activeWorkspaceView = useWorkspaceStore((s) => s.activeWorkspaceView);
  const feedStatus = useWorkspaceStore((s) => s.feedStatus);
  const feedProvider = useWorkspaceStore((s) => s.feedProvider);
  const feedReason = useWorkspaceStore((s) => s.feedReason);
  const staleSince = useWorkspaceStore((s) => s.staleSince);
  const overallFeedStatus = useWorkspaceStore((s) => s.overallFeedStatus);
  const providerHealth = useWorkspaceStore((s) => s.providerHealth);
  const liveSymbolsCount = useWorkspaceStore((s) => s.liveSymbolsCount);
  const staleSymbolsCount = useWorkspaceStore((s) => s.staleSymbolsCount);
  const unavailableSymbolsCount = useWorkspaceStore((s) => s.unavailableSymbolsCount);
  const marketStatusUpdatedAt = useWorkspaceStore((s) => s.marketStatusUpdatedAt);
  const refreshMarketStatus = useWorkspaceStore((s) => s.refreshMarketStatus);
  const setConnectionsModalOpen = useWorkspaceStore((s) => s.setConnectionsModalOpen);

  const [open, setOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const rootRef = useRef<HTMLDivElement | null>(null);

  // Close on outside click or Escape
  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
      }
    };
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  // Refresh health immediately on open and keep tick ages ticking cleanly while visible
  useEffect(() => {
    if (!open) return;
    setNowMs(Date.now());
    void refreshMarketStatus();
    const clockTimer = window.setInterval(() => setNowMs(Date.now()), 1000);
    const pollTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void refreshMarketStatus();
      }
    }, 10_000);
    return () => {
      window.clearInterval(clockTimer);
      window.clearInterval(pollTimer);
    };
  }, [open, refreshMarketStatus]);

  // Periodic background health sync while closed so topbar status never drifts stale
  useEffect(() => {
    const bgTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void refreshMarketStatus();
      }
    }, 25_000);
    return () => window.clearInterval(bgTimer);
  }, [refreshMarketStatus]);

  const effectiveStatus: FeedStatus =
    activeWorkspaceView === 'heatmap' ? overallFeedStatus : feedStatus;
  const visual = getStatusVisual(effectiveStatus);

  const providerRows = useMemo(() => {
    const byId = new Map<FeedProviderId, ProviderFeedHealth>();
    for (const p of providerHealth) {
      byId.set(p.provider, p);
    }
    return CANONICAL_PROVIDERS.map((meta) => {
      const live = byId.get(meta.id);
      if (live) {
        return { meta, health: live };
      }
      return {
        meta,
        health: {
          provider: meta.id,
          assetClasses: meta.defaultAssets,
          configured: Boolean(meta.publicFeed),
          connected: false,
          status: 'unavailable' as FeedStatus,
          circuitState: 'closed' as CircuitState,
          lastTickAt: null,
          lastError: null,
          reconnectAttempts: 0,
          subscribedSymbols: 0,
        },
      };
    });
  }, [providerHealth]);

  const handleManualRefresh = async () => {
    setRefreshing(true);
    try {
      await refreshMarketStatus();
      setNowMs(Date.now());
    } finally {
      setRefreshing(false);
    }
  };

  const staleClock = formatClock(staleSince);
  const statusUpdatedClock = formatClock(marketStatusUpdatedAt);
  const activeProviderLabel = feedProvider
    ? (PROVIDER_LABELS[feedProvider.toLowerCase()] ?? feedProvider)
    : null;

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        data-testid="topbar-feed-status-pill"
        aria-label={`Market feed status: ${visual.label}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={
          effectiveStatus === 'live'
            ? `Live market data${activeProviderLabel ? ` via ${activeProviderLabel}` : ''}`
            : feedReason ?? `Market feed status: ${visual.label}`
        }
        onClick={() => setOpen((v) => !v)}
        className={`h-[28px] px-2.5 rounded-[6px] border flex items-center gap-1.5 text-[11.5px] font-medium transition-colors cursor-pointer whitespace-nowrap ${
          open
            ? 'border-[var(--tv-border-strong)] bg-[var(--tv-bg-active)] text-[var(--tv-text-primary)]'
            : 'border-[var(--tv-border)] bg-[var(--tv-bg-elevated)]/70 hover:bg-[var(--tv-bg-hover)] hover:border-[var(--tv-border-strong)]'
        }`}
      >
        <span className={`w-[6px] h-[6px] rounded-full shrink-0 ${visual.dotClass}`} />
        <span className={visual.textClass}>{visual.label}</span>
        <ChevronDown className="w-3 h-3 text-[var(--tv-text-muted)] shrink-0" />
      </button>

      {open && (
        <div
          data-testid="feed-status-popover"
          role="dialog"
          aria-label="Market data feed health"
          className="absolute top-[36px] right-0 z-50 w-[356px] rounded-[10px] border border-[var(--tv-border-strong)] bg-[var(--tv-bg-elevated)] shadow-[0_18px_48px_rgba(0,0,0,0.45)] overflow-hidden"
        >
          {/* Popover Header */}
          <div className="px-3.5 py-2.5 border-b border-[var(--tv-border)] bg-[var(--tv-bg-panel)] flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[12px] font-semibold text-[var(--tv-text-primary)] tracking-[-0.01em]">
                Market Data Feeds
              </div>
              <div className="mt-0.5 flex items-center gap-2 text-[10.5px] font-mono tabular-nums text-[var(--tv-text-muted)]">
                <span>
                  <span className="text-[var(--tv-bull)]">{liveSymbolsCount}</span> live
                </span>
                <span>·</span>
                <span>
                  <span className={staleSymbolsCount > 0 ? 'text-[var(--tv-accent)]' : ''}>
                    {staleSymbolsCount}
                  </span>{' '}
                  delayed
                </span>
                <span>·</span>
                <span>{unavailableSymbolsCount} unconfigured</span>
              </div>
            </div>
            <button
              type="button"
              aria-label="Refresh feed status"
              title={statusUpdatedClock ? `Last checked ${statusUpdatedClock}` : 'Refresh feed status'}
              onClick={() => void handleManualRefresh()}
              className="w-[26px] h-[26px] rounded-[6px] border border-[var(--tv-border)] bg-[var(--tv-bg-elevated)] hover:bg-[var(--tv-bg-hover)] text-[var(--tv-text-secondary)] hover:text-[var(--tv-text-primary)] flex items-center justify-center transition-colors cursor-pointer shrink-0"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            </button>
          </div>

          {/* Active Chart Symbol Feed Context */}
          {activeWorkspaceView === 'chart' && (
            <div className="px-3.5 py-2 border-b border-[var(--tv-border-subtle)] bg-[var(--tv-bg-canvas)]/55 flex flex-col gap-1">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="text-[var(--tv-text-muted)]">
                  Active Chart:{' '}
                  <span className="font-mono font-semibold text-[var(--tv-text-primary)]">
                    {symbol}
                  </span>
                </span>
                <span className="inline-flex items-center gap-1.5 font-mono text-[10.5px] tabular-nums">
                  <span className={`w-[5.5px] h-[5.5px] rounded-full ${getStatusVisual(feedStatus).dotClass}`} />
                  <span className="text-[var(--tv-text-secondary)]">
                    {getStatusVisual(feedStatus).label}
                    {activeProviderLabel ? ` · ${activeProviderLabel}` : ''}
                  </span>
                </span>
              </div>
              {feedStatus !== 'live' && (feedReason || staleClock) && (
                <div className="text-[10.5px] text-[var(--tv-text-muted)] leading-snug">
                  {staleClock ? `Last update ${staleClock}` : null}
                  {staleClock && feedReason ? ' · ' : null}
                  {feedReason}
                </div>
              )}
            </div>
          )}

          {/* Per-Provider Health Table */}
          <div className="divide-y divide-[var(--tv-border-subtle)] max-h-[300px] overflow-y-auto">
            {providerRows.map(({ meta, health }) => {
              const pVisual = getStatusVisual(health.status);
              const circuit = getCircuitBadge(health.circuitState);
              const assetSummary = (
                health.assetClasses.length > 0 ? health.assetClasses : meta.defaultAssets
              )
                .map((a) => ASSET_LABELS[a] ?? a)
                .join(' · ');
              const dotClass =
                health.status === 'unavailable' && !health.configured
                  ? 'bg-[var(--tv-text-muted)]/60'
                  : pVisual.dotClass;

              return (
                <div
                  key={meta.id}
                  data-testid={`feed-provider-row-${meta.id}`}
                  className="px-3.5 py-2 flex flex-col gap-1 hover:bg-[var(--tv-bg-hover)]/45 transition-colors"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className={`w-[6px] h-[6px] rounded-full shrink-0 ${dotClass}`} />
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="text-[12px] font-semibold text-[var(--tv-text-primary)] truncate">
                            {meta.label}
                          </span>
                          {!health.configured && !meta.publicFeed && (
                            <span className="text-[9.5px] px-1.5 py-[1px] rounded bg-[var(--tv-bg-panel)] border border-[var(--tv-border)] text-[var(--tv-text-muted)]">
                              No key
                            </span>
                          )}
                        </div>
                        <div className="text-[10px] text-[var(--tv-text-muted)] truncate">
                          {assetSummary}
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-col items-end gap-0.5 shrink-0">
                      <div className="flex items-center gap-1.5">
                        <span className="text-[10.5px] font-medium text-[var(--tv-text-secondary)]">
                          {pVisual.shortLabel}
                        </span>
                        <span
                          title={`Circuit breaker: ${health.circuitState}`}
                          className={`px-1.5 py-[1px] rounded border font-mono text-[9.5px] leading-tight ${circuit.className}`}
                        >
                          {circuit.label}
                        </span>
                      </div>
                      <div className="text-[10px] font-mono tabular-nums text-[var(--tv-text-muted)]">
                        {formatTickAge(health.lastTickAt, nowMs)}
                        {health.subscribedSymbols > 0
                          ? ` · ${health.subscribedSymbols} sym`
                          : ''}
                      </div>
                    </div>
                  </div>

                  {health.lastError && health.status !== 'live' && (
                    <div
                      title={health.lastError}
                      className="pl-3.5 text-[10px] text-[var(--tv-text-muted)] truncate"
                    >
                      {health.lastError}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Popover Footer CTA */}
          <div className="p-2.5 border-t border-[var(--tv-border)] bg-[var(--tv-bg-panel)]">
            <button
              type="button"
              data-testid="feed-status-configure-btn"
              onClick={() => {
                setOpen(false);
                setConnectionsModalOpen(true);
              }}
              className="w-full h-[30px] px-3 rounded-[7px] bg-[var(--tv-cta-bg)] hover:bg-[var(--tv-cta-hover)] text-[var(--tv-cta-text)] text-[11.5px] font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
            >
              <Plug className="w-3.5 h-3.5" />
              <span>Configure Feeds</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
