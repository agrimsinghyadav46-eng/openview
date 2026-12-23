import { useEffect, useState, type FormEvent } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Play,
  Plug,
  Plus,
  Sparkles,
  X,
} from 'lucide-react';
import type { AssetClass, FeedStatus, SymbolInfo } from '../../../shared/types';
import { useWorkspaceStore } from '../../state/workspaceStore';

const ASSET_GROUP_LABELS: ReadonlyArray<{ key: AssetClass; label: string }> = [
  { key: 'indices', label: 'Indices' },
  { key: 'metals', label: 'Metals' },
  { key: 'forex', label: 'Forex' },
  { key: 'crypto', label: 'Crypto' },
  { key: 'stocks', label: 'Equities' },
];

function getDisplayDecimals(row: { symbol: string; assetClass: AssetClass; last: number }): number {
  const sym = row.symbol.toUpperCase();
  if (sym.endsWith('JPY') || sym === 'USDINR' || sym === 'XAGUSD' || sym === 'XAGEUR' || sym === 'DXY') {
    return 3;
  }
  if (row.assetClass === 'forex' || sym === 'XCUUSD' || Math.abs(row.last) < 10) {
    return 4;
  }
  return 2;
}

function formatNumber(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function hasLiveQuote(row: SymbolInfo): boolean {
  return (
    row.feedStatus !== 'unavailable' &&
    row.hasLivePrice !== false &&
    Number.isFinite(row.last) &&
    row.last > 0
  );
}

function formatRowPrice(row: SymbolInfo): string {
  if (!hasLiveQuote(row)) return '—';
  return row.last.toFixed(getDisplayDecimals(row));
}

function formatStaleTooltip(row: SymbolInfo, nowMs: number): string | undefined {
  if (row.feedStatus === 'unavailable' || !hasLiveQuote(row)) {
    return row.feedReason ?? 'No live market feed configured for this instrument.';
  }
  if (row.feedStatus !== 'delayed' && row.feedStatus !== 'reconnecting') {
    return undefined;
  }
  const refMs =
    row.staleSince ??
    (row.updatedAt ? Date.parse(row.updatedAt) : null);
  const label = row.feedStatus === 'reconnecting' ? 'Reconnecting' : 'Delayed quote';
  if (!refMs || !Number.isFinite(refMs) || refMs <= 0) {
    return row.feedReason ? `${label} · ${row.feedReason}` : label;
  }
  const diffSec = Math.max(0, Math.floor((nowMs - refMs) / 1000));
  const ageStr =
    diffSec < 60
      ? `${diffSec}s ago`
      : diffSec < 3600
        ? `${Math.floor(diffSec / 60)}m ${diffSec % 60}s ago`
        : `${Math.floor(diffSec / 3600)}h ${Math.floor((diffSec % 3600) / 60)}m ago`;
  const clock = new Date(refMs).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  return `${label} · last update ${clock} (${ageStr})${row.feedReason ? ` · ${row.feedReason}` : ''}`;
}

export function WatchlistPanel() {
  const symbol = useWorkspaceStore((s) => s.symbol);
  const symbolInfo = useWorkspaceStore((s) => s.symbolInfo);
  const feedStatus = useWorkspaceStore((s) => s.feedStatus);
  const feedReason = useWorkspaceStore((s) => s.feedReason);
  const tickFlashBySymbol = useWorkspaceStore((s) => s.tickFlashBySymbol);
  const watchlist = useWorkspaceStore((s) => s.watchlist);
  const catalogSymbols = useWorkspaceStore((s) => s.catalogSymbols);
  const setSymbol = useWorkspaceStore((s) => s.setSymbol);
  const addToWatchlist = useWorkspaceStore((s) => s.addToWatchlist);
  const removeFromWatchlist = useWorkspaceStore((s) => s.removeFromWatchlist);
  const setActiveRightTab = useWorkspaceStore((s) => s.setActiveRightTab);
  const setActiveBottomTab = useWorkspaceStore((s) => s.setActiveBottomTab);
  const setBottomDrawerOpen = useWorkspaceStore((s) => s.setBottomDrawerOpen);
  const setConnectionsModalOpen = useWorkspaceStore((s) => s.setConnectionsModalOpen);

  const [addInput, setAddInput] = useState('');
  const [addError, setAddError] = useState<string | null>(null);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [sortBy, setSortBy] = useState<'default' | 'symbol' | 'changePercent'>('default');
  const [flashNowMs, setFlashNowMs] = useState(() => Date.now());

  useEffect(() => {
    const timestamps = Object.values(tickFlashBySymbol).map((f) => f.at);
    if (timestamps.length === 0) return;
    const now = Date.now();
    setFlashNowMs(now);
    const timer = window.setTimeout(() => setFlashNowMs(Date.now()), 750);
    return () => window.clearTimeout(timer);
  }, [tickFlashBySymbol]);

  const handleAdd = async (e: FormEvent) => {
    e.preventDefault();
    const raw = addInput.trim().toUpperCase();
    if (!raw) return;
    setAddError(null);

    const known = catalogSymbols.some((c) => c.symbol === raw);
    const prevLen = watchlist.length;
    await addToWatchlist(raw);
    const nextWatchlist = useWorkspaceStore.getState().watchlist;
    if (!known && nextWatchlist.length === prevLen && !nextWatchlist.some((w) => w.symbol === raw)) {
      setAddError(`Symbol "${raw}" not found.`);
      return;
    }
    setAddInput('');
  };

  const toggleGroup = (key: string) => {
    setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const activeDetails =
    symbolInfo ?? watchlist.find((w) => w.symbol === symbol) ?? null;

  const activeDetailsHasPrice = activeDetails ? hasLiveQuote(activeDetails) : false;
  const activeDetailsStatus: FeedStatus = activeDetails
    ? activeDetails.symbol === symbol
      ? feedStatus
      : (activeDetails.feedStatus ?? (activeDetailsHasPrice ? 'live' : 'unavailable'))
    : 'unavailable';

  return (
    <div data-testid="watchlist-panel" className="h-full flex flex-col min-h-0 bg-[var(--tv-bg-panel)]">
      {/* Header + Add Symbol */}
      <div className="px-3.5 py-2.5 border-b border-[var(--tv-border)] flex flex-col gap-2 shrink-0">
        <div className="flex items-center justify-between">
          <span className="text-[13px] font-semibold tracking-[-0.01em] text-[var(--tv-text-primary)]">
            Watchlist
          </span>
          <span className="text-[11px] font-mono text-[var(--tv-text-muted)] tabular-nums">
            {watchlist.length}
          </span>
        </div>

        <form onSubmit={(e) => void handleAdd(e)} className="flex items-center gap-1.5">
          <input
            type="text"
            data-testid="watchlist-add-input"
            value={addInput}
            onChange={(e) => {
              setAddInput(e.target.value);
              if (addError) setAddError(null);
            }}
            placeholder="Add ticker (e.g. XPTUSD, AMZN)…"
            aria-label="Add symbol to watchlist"
            className="flex-1 min-w-0 h-[28px] px-2.5 rounded-[6px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[12px] text-[var(--tv-text-primary)] placeholder:text-[var(--tv-text-muted)] focus:outline-none focus:border-[var(--tv-accent)]"
          />
          <button
            type="submit"
            data-testid="watchlist-add-btn"
            aria-label="Add to watchlist"
            className="w-[28px] h-[28px] rounded-[6px] bg-[var(--tv-bg-elevated)] hover:bg-[var(--tv-bg-hover)] border border-[var(--tv-border)] flex items-center justify-center text-[var(--tv-text-secondary)] hover:text-[var(--tv-text-primary)] transition-colors cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
        </form>

        {addError && (
          <div className="text-[11px] text-[var(--tv-bear)]">{addError}</div>
        )}
      </div>

      {/* Column Headers */}
      <div className="px-3.5 py-1.5 border-b border-[var(--tv-border)] grid grid-cols-[minmax(0,1fr)_70px_62px_52px] gap-1.5 text-[10.5px] font-medium text-[var(--tv-text-muted)] shrink-0">
        <button
          type="button"
          onClick={() => setSortBy((s) => (s === 'symbol' ? 'default' : 'symbol'))}
          className="text-left hover:text-[var(--tv-text-primary)] cursor-pointer"
        >
          Symbol
        </button>
        <span className="text-right">Last</span>
        <span className="text-right">Chg</span>
        <button
          type="button"
          onClick={() =>
            setSortBy((s) => (s === 'changePercent' ? 'default' : 'changePercent'))
          }
          className="text-right hover:text-[var(--tv-text-primary)] cursor-pointer"
        >
          Chg%
        </button>
      </div>

      {/* Scrollable Institutional Market Table */}
      <div className="flex-1 min-h-0 overflow-y-auto">
        {ASSET_GROUP_LABELS.map((group) => {
          let items = watchlist.filter((w) => w.assetClass === group.key);
          if (items.length === 0) return null;
          if (sortBy === 'symbol') {
            items = [...items].sort((a, b) => a.symbol.localeCompare(b.symbol));
          } else if (sortBy === 'changePercent') {
            items = [...items].sort((a, b) => {
              const aLive = hasLiveQuote(a);
              const bLive = hasLiveQuote(b);
              if (aLive !== bLive) return aLive ? -1 : 1;
              return b.changePercent - a.changePercent;
            });
          }
          const isCollapsed = Boolean(collapsedGroups[group.key]);

          return (
            <div key={group.key}>
              <button
                type="button"
                onClick={() => toggleGroup(group.key)}
                className="w-full px-3.5 py-1.5 flex items-center justify-between text-[11px] font-medium text-[var(--tv-text-muted)] border-b border-[var(--tv-border-subtle)] bg-[var(--tv-bg-canvas)]/45 hover:text-[var(--tv-text-primary)] cursor-pointer transition-colors"
              >
                <span className="flex items-center gap-1.5">
                  {isCollapsed ? (
                    <ChevronRight className="w-3 h-3" />
                  ) : (
                    <ChevronDown className="w-3 h-3" />
                  )}
                  <span>{group.label}</span>
                </span>
                <span className="font-mono text-[10px] opacity-65">{items.length}</span>
              </button>

              {!isCollapsed &&
                items.map((row) => {
                  const isSelected = row.symbol === symbol;
                  const priced = hasLiveQuote(row);
                  const isDelayed =
                    priced &&
                    (row.feedStatus === 'delayed' || row.feedStatus === 'reconnecting');
                  const staleTooltip = formatStaleTooltip(row, flashNowMs);
                  const pos = row.change >= 0;
                  const flash = tickFlashBySymbol[row.symbol.toUpperCase()];
                  const isFlashing = priced && flash !== undefined && flashNowMs - flash.at < 700;
                  const lastPriceClass = !priced
                    ? 'text-[var(--tv-text-muted)]'
                    : isFlashing
                      ? flash.dir === 'up'
                        ? 'text-[var(--tv-bull)] bg-[var(--tv-bull)]/12 rounded px-1 -mr-1'
                        : 'text-[var(--tv-bear)] bg-[var(--tv-bear)]/12 rounded px-1 -mr-1'
                      : 'text-[var(--tv-text-primary)]';

                  return (
                    <div
                      key={row.symbol}
                      data-testid={`watchlist-row-${row.symbol}`}
                      role="button"
                      tabIndex={0}
                      title={staleTooltip}
                      onClick={() => void setSymbol(row.symbol)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          void setSymbol(row.symbol);
                        }
                      }}
                      className={`group relative px-3.5 py-2 grid grid-cols-[minmax(0,1fr)_70px_62px_52px] gap-1.5 items-center text-[11.5px] border-b border-[var(--tv-border-subtle)] cursor-pointer transition-colors ${
                        isSelected
                          ? 'bg-[var(--tv-bg-elevated)]'
                          : 'hover:bg-[var(--tv-bg-hover)]/55'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 leading-tight">
                          <span
                            className={`font-semibold text-[12px] truncate ${
                              priced
                                ? 'text-[var(--tv-text-primary)]'
                                : 'text-[var(--tv-text-secondary)]'
                            }`}
                          >
                            {row.symbol}
                          </span>
                          {isDelayed && (
                            <span
                              title={staleTooltip}
                              className={`w-[5px] h-[5px] rounded-full shrink-0 bg-[var(--tv-warn)] ${
                                row.feedStatus === 'reconnecting' ? 'animate-pulse' : ''
                              }`}
                            />
                          )}
                        </div>
                        <div className="text-[10px] text-[var(--tv-text-muted)] truncate leading-tight mt-0.5 flex items-center gap-1">
                          <span className="truncate">{row.exchange}</span>
                          {!priced && (
                            <span className="shrink-0 font-mono text-[9.5px] text-[var(--tv-text-muted)] opacity-85">
                              · No Feed
                            </span>
                          )}
                        </div>
                      </div>
                      <span
                        title={staleTooltip}
                        className={`text-right font-mono tabular-nums text-[11.5px] font-medium transition-colors duration-300 ${lastPriceClass}`}
                      >
                        {formatRowPrice(row)}
                      </span>
                      {priced ? (
                        <>
                          <span
                            className={`text-right font-mono tabular-nums text-[11px] ${
                              pos ? 'text-[var(--tv-bull)]' : 'text-[var(--tv-bear)]'
                            }`}
                          >
                            {pos ? '+' : ''}
                            {row.change.toFixed(getDisplayDecimals(row))}
                          </span>
                          <span
                            className={`text-right font-mono tabular-nums text-[11.5px] ${
                              pos ? 'text-[var(--tv-bull)]' : 'text-[var(--tv-bear)]'
                            }`}
                          >
                            {pos ? '+' : ''}
                            {row.changePercent.toFixed(2)}%
                          </span>
                        </>
                      ) : (
                        <>
                          <span className="text-right font-mono tabular-nums text-[11px] text-[var(--tv-text-muted)]">
                            —
                          </span>
                          <span className="text-right font-mono tabular-nums text-[11px] text-[var(--tv-text-muted)]">
                            —
                          </span>
                        </>
                      )}

                      <button
                        type="button"
                        data-testid={`watchlist-remove-${row.symbol}`}
                        aria-label={`Remove ${row.symbol}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          removeFromWatchlist(row.symbol);
                        }}
                        className="opacity-0 group-hover:opacity-100 focus:opacity-100 flex absolute right-1.5 top-1/2 -translate-y-1/2 w-[18px] h-[18px] rounded-[4px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] items-center justify-center text-[var(--tv-text-muted)] hover:text-[var(--tv-bear)] cursor-pointer transition-opacity"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </div>
                  );
                })}
            </div>
          );
        })}
      </div>

      {/* Lower Symbol Details Section (Clean Single-Elevation Surface) */}
      <div
        data-testid="symbol-details-card"
        className="shrink-0 border-t border-[var(--tv-border)] px-3.5 py-3 bg-[var(--tv-bg-panel)] flex flex-col gap-2.5"
      >
        {activeDetails ? (
          <>
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[14px] font-bold tracking-[-0.015em] text-[var(--tv-text-primary)] truncate">
                  {activeDetails.symbol}
                </div>
                <div className="text-[11px] text-[var(--tv-text-muted)] truncate">
                  {activeDetails.name} · {activeDetails.exchange}
                </div>
              </div>
              <span
                title={formatStaleTooltip(activeDetails, flashNowMs)}
                className={`inline-flex items-center gap-1.5 text-[11px] shrink-0 ${
                  activeDetailsStatus === 'delayed' || activeDetailsStatus === 'reconnecting'
                    ? 'text-[var(--tv-warn)]'
                    : activeDetailsStatus === 'unavailable'
                      ? 'text-[var(--tv-text-muted)]'
                      : activeDetails.marketOpen !== false
                        ? 'text-[var(--tv-text-secondary)]'
                        : 'text-[var(--tv-text-muted)]'
                }`}
              >
                <span
                  className={`w-[6px] h-[6px] rounded-full ${
                    activeDetailsStatus === 'live'
                      ? activeDetails.marketOpen !== false
                        ? 'bg-[var(--tv-bull)]'
                        : 'bg-[var(--tv-text-muted)]'
                      : activeDetailsStatus === 'delayed'
                        ? 'bg-[var(--tv-warn)]'
                        : activeDetailsStatus === 'reconnecting'
                          ? 'bg-[var(--tv-warn)] animate-pulse'
                          : 'bg-[var(--tv-bear)]'
                  }`}
                />
                {activeDetailsStatus === 'live'
                  ? activeDetails.marketOpen !== false
                    ? 'Live'
                    : 'Closed'
                  : activeDetailsStatus === 'delayed'
                    ? 'Delayed'
                    : activeDetailsStatus === 'reconnecting'
                      ? 'Reconnecting'
                      : 'No Feed'}
              </span>
            </div>

            {activeDetailsHasPrice && activeDetailsStatus !== 'unavailable' ? (
              <>
                <div className="flex items-baseline gap-2 font-mono tabular-nums">
                  <span className="text-[21px] font-bold tracking-tight text-[var(--tv-text-primary)]">
                    {formatRowPrice(activeDetails)}
                  </span>
                  <span className="text-[11px] font-sans text-[var(--tv-text-muted)]">
                    {activeDetails.currency ?? 'USD'}
                  </span>
                  <span
                    className={`text-[12px] font-medium ${
                      activeDetails.change >= 0 ? 'text-[var(--tv-bull)]' : 'text-[var(--tv-bear)]'
                    }`}
                  >
                    {activeDetails.change >= 0 ? '+' : ''}
                    {activeDetails.change.toFixed(getDisplayDecimals(activeDetails))}{' '}
                    ({activeDetails.change >= 0 ? '+' : ''}
                    {activeDetails.changePercent.toFixed(2)}%)
                  </span>
                </div>

                {/* Day Range Position Indicator */}
                {activeDetails.dayLow !== undefined &&
                  activeDetails.dayHigh !== undefined &&
                  activeDetails.dayHigh > 0 && (
                    <div className="flex flex-col gap-1.5">
                      <div className="flex justify-between text-[10.5px] text-[var(--tv-text-muted)]">
                        <span>Day Range</span>
                        <span className="font-mono tabular-nums text-[var(--tv-text-secondary)]">
                          {activeDetails.dayLow.toFixed(getDisplayDecimals(activeDetails))} –{' '}
                          {activeDetails.dayHigh.toFixed(getDisplayDecimals(activeDetails))}
                        </span>
                      </div>
                      {(() => {
                        const span = Math.max(1e-6, activeDetails.dayHigh - activeDetails.dayLow);
                        const pct = Math.max(
                          3,
                          Math.min(
                            97,
                            ((activeDetails.last - activeDetails.dayLow) / span) * 100,
                          ),
                        );
                        return (
                          <div className="relative w-full h-[3px] rounded-full bg-[var(--tv-bg-active)]">
                            <span
                              className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-[7px] h-[7px] rounded-full bg-[var(--tv-text-primary)] ring-2 ring-[var(--tv-bg-panel)]"
                              style={{ left: `${pct}%` }}
                            />
                          </div>
                        );
                      })()}
                    </div>
                  )}

                {/* Key Stats Grid */}
                <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] pt-2 border-t border-[var(--tv-border-subtle)]">
                  <div className="col-span-2 flex justify-between">
                    <span className="text-[var(--tv-text-muted)]">Volume / 30D Avg</span>
                    <span className="font-mono tabular-nums text-[var(--tv-text-secondary)]">
                      {formatNumber(activeDetails.volume)} / {formatNumber(activeDetails.avgVolume30d)}
                    </span>
                  </div>
                  {activeDetails.fiftyTwoWeekLow !== undefined &&
                    activeDetails.fiftyTwoWeekHigh !== undefined &&
                    activeDetails.fiftyTwoWeekHigh > 0 && (
                      <div className="col-span-2 flex justify-between">
                        <span className="text-[var(--tv-text-muted)]">52W Range</span>
                        <span className="font-mono tabular-nums text-[var(--tv-text-secondary)]">
                          {activeDetails.fiftyTwoWeekLow.toFixed(getDisplayDecimals(activeDetails))} –{' '}
                          {activeDetails.fiftyTwoWeekHigh.toFixed(getDisplayDecimals(activeDetails))}
                        </span>
                      </div>
                    )}
                  {activeDetails.marketCap && (
                    <div className="flex justify-between">
                      <span className="text-[var(--tv-text-muted)]">Mkt Cap</span>
                      <span className="font-mono tabular-nums text-[var(--tv-text-secondary)]">
                        {activeDetails.marketCap}
                      </span>
                    </div>
                  )}
                  {activeDetails.peRatio !== undefined && (
                    <div className="flex justify-between">
                      <span className="text-[var(--tv-text-muted)]">P/E</span>
                      <span className="font-mono tabular-nums text-[var(--tv-text-secondary)]">
                        {activeDetails.peRatio.toFixed(1)}
                      </span>
                    </div>
                  )}
                </div>
              </>
            ) : (
              <div className="flex flex-col gap-2 py-1">
                <div className="flex items-baseline gap-2 font-mono tabular-nums">
                  <span className="text-[21px] font-bold tracking-tight text-[var(--tv-text-muted)]">
                    —
                  </span>
                  <span className="text-[11px] font-sans text-[var(--tv-text-muted)]">
                    Feed Unavailable
                  </span>
                </div>
                <p className="text-[11px] leading-snug text-[var(--tv-text-muted)]">
                  {activeDetails.feedReason ??
                    (activeDetails.symbol === symbol ? feedReason : null) ??
                    'Configure a market data provider in Connections Vault to stream quotes for this instrument.'}
                </p>
                <button
                  type="button"
                  onClick={() => setConnectionsModalOpen(true)}
                  className="h-[28px] px-2.5 rounded-[6px] border border-[var(--tv-border-strong)] bg-[var(--tv-bg-elevated)] hover:bg-[var(--tv-bg-hover)] text-[11px] font-medium text-[var(--tv-text-primary)] inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                >
                  <Plug className="w-3 h-3 text-[var(--tv-text-muted)]" />
                  <span>Configure Market Feeds</span>
                </button>
              </div>
            )}

            {/* Clean Inline Desk Actions */}
            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => setActiveRightTab('ai')}
                className="flex-1 h-[30px] rounded-[6px] bg-[var(--tv-cta-bg)] hover:bg-[var(--tv-cta-hover)] text-[var(--tv-cta-text)] text-[11.5px] font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
              >
                <Sparkles className="w-3 h-3" />
                Ask Agent
              </button>
              <button
                type="button"
                onClick={() => {
                  setActiveBottomTab('forward_test');
                  setBottomDrawerOpen(true);
                }}
                className="flex-1 h-[30px] rounded-[6px] bg-[var(--tv-bg-elevated)] hover:bg-[var(--tv-bg-hover)] border border-[var(--tv-border)] text-[11.5px] font-medium text-[var(--tv-text-primary)] flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
              >
                <Play className="w-3 h-3 text-[var(--tv-text-muted)]" />
                Paper Desk
              </button>
            </div>
          </>
        ) : (
          <div className="text-[12px] text-[var(--tv-text-muted)]">
            Loading symbol details…
          </div>
        )}
      </div>
    </div>
  );
}
