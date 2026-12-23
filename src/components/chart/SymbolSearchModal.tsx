import { useEffect, useMemo, useRef, useState } from 'react';
import { GitCompare, Search, X } from 'lucide-react';
import type { AssetClass } from '../../../shared/types';
import { apiClient } from '../../lib/apiClient';
import { useWorkspaceStore } from '../../state/workspaceStore';
import {
  mergeResults,
  moveActiveIndex,
  remoteKey,
  type AssetFilter,
  type RemoteBatch,
} from './symbolSearchLogic';

type FilterTab = 'All' | 'Stocks' | 'Crypto' | 'Forex' | 'Metals' | 'Indices';

const FILTER_TABS: ReadonlyArray<{ label: FilterTab; value: AssetClass | 'all' }> = [
  { label: 'All', value: 'all' },
  { label: 'Forex', value: 'forex' },
  { label: 'Metals', value: 'metals' },
  { label: 'Crypto', value: 'crypto' },
  { label: 'Stocks', value: 'stocks' },
  { label: 'Indices', value: 'indices' },
];

export function SymbolSearchModal() {
  const catalogSymbols = useWorkspaceStore((s) => s.catalogSymbols);
  const activeSymbol = useWorkspaceStore((s) => s.symbol);
  const compareModalMode = useWorkspaceStore((s) => s.compareModalMode);
  const liveMarketData = useWorkspaceStore((s) => s.liveMarketData);
  const setSymbol = useWorkspaceStore((s) => s.setSymbol);
  const addCompareSymbol = useWorkspaceStore((s) => s.addCompareSymbol);
  const setSymbolSearchOpen = useWorkspaceStore((s) => s.setSymbolSearchOpen);

  const [query, setQuery] = useState('');
  const [assetFilter, setAssetFilter] = useState<AssetFilter>('all');
  const [remoteBatch, setRemoteBatch] = useState<RemoteBatch | null>(null);
  const [activeIndex, setActiveIndex] = useState(-1);
  const listRef = useRef<HTMLDivElement>(null);
  const [searchingRemote, setSearchingRemote] = useState(false);

  useEffect(() => {
    const trimmed = query.trim();
    if (!liveMarketData || trimmed.length < 2) {
      setRemoteBatch(null);
      setSearchingRemote(false);
      return;
    }

    let cancelled = false;
    const key = remoteKey(trimmed, assetFilter);
    const controller = new AbortController();
    setSearchingRemote(true);

    const timer = window.setTimeout(async () => {
      try {
        const res = await apiClient.getSymbols(
          { q: trimmed, assetClass: assetFilter, live: true },
          controller.signal,
        );
        if (!cancelled) {
          setRemoteBatch({ key, symbols: res.symbols });
          setSearchingRemote(false);
        }
      } catch {
        if (!cancelled) {
          setRemoteBatch(null);
          setSearchingRemote(false);
        }
      }
    }, 250);

    return () => {
      cancelled = true;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [assetFilter, liveMarketData, query]);

  const filtered = useMemo(
    () => mergeResults(catalogSymbols, query, assetFilter, remoteBatch),
    [assetFilter, catalogSymbols, query, remoteBatch],
  );

  useEffect(() => {
    setActiveIndex(-1);
  }, [query, assetFilter]);

  useEffect(() => {
    if (activeIndex < 0) return;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-row-index="${activeIndex}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  const selectSymbol = (symbol: string) => {
    if (compareModalMode && symbol !== activeSymbol) {
      addCompareSymbol(symbol);
    } else {
      void setSymbol(symbol);
    }
    setSymbolSearchOpen(false);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      setSymbolSearchOpen(false);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((cur) => moveActiveIndex(cur, e.key, filtered.length));
    } else if (e.key === 'Enter' && e.target instanceof HTMLInputElement) {
      const pick = filtered[activeIndex >= 0 ? activeIndex : 0];
      if (pick) {
        e.preventDefault();
        selectSymbol(pick.symbol);
      }
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-[3px] flex items-center justify-center p-4"
      onClick={() => setSymbolSearchOpen(false)}
      onKeyDown={onKeyDown}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Symbol search"
        data-testid="symbol-search-modal"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[620px] rounded-[12px] border border-[var(--tv-border-strong)] bg-[var(--tv-bg-panel)] shadow-2xl overflow-hidden flex flex-col max-h-[80vh]"
      >
        {/* Header */}
        <div className="shrink-0 px-5 py-3.5 border-b border-[var(--tv-border)] flex items-center justify-between">
          <span className="font-semibold text-[14.5px] tracking-[-0.015em] text-[var(--tv-text-primary)]">
            {compareModalMode ? 'Compare Instrument' : 'Symbol Search'}
          </span>
          <button
            type="button"
            aria-label="Close symbol search"
            onClick={() => setSymbolSearchOpen(false)}
            className="w-7 h-7 rounded-[6px] flex items-center justify-center text-[var(--tv-text-muted)] hover:bg-[var(--tv-bg-hover)] hover:text-[var(--tv-text-primary)] transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Search Input */}
        <div className="shrink-0 px-5 py-3 border-b border-[var(--tv-border)] flex items-center gap-2.5 bg-[var(--tv-bg-elevated)]/60">
          <Search className="w-4 h-4 text-[var(--tv-text-muted)] shrink-0" />
          <input
            type="text"
            data-testid="symbol-search-input"
            aria-label="Search symbols"
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search Forex (EURUSD, GBPJPY), Metals (XAUUSD, XAGUSD), Crypto, Stocks, Indicesâ€¦"
            className="flex-1 bg-transparent text-[13px] text-[var(--tv-text-primary)] placeholder:text-[var(--tv-text-muted)] focus:outline-none"
          />
          {searchingRemote && (
            <span className="text-[11px] text-[var(--tv-text-muted)] shrink-0">
              Searchingâ€¦
            </span>
          )}
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="text-[11px] text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)] cursor-pointer"
            >
              Clear
            </button>
          )}
        </div>

        {/* Asset Class Tabs */}
        <div data-testid="symbol-search-tabs" className="shrink-0 min-h-[37px] px-5 border-b border-[var(--tv-border)] flex items-center gap-4 overflow-x-auto overflow-y-hidden no-scrollbar">
          {FILTER_TABS.map((tab) => {
            const active = assetFilter === tab.value;
            return (
              <button
                key={tab.label}
                type="button"
                onClick={() => setAssetFilter(tab.value)}
                className={`relative h-[36px] flex items-center text-[12px] transition-colors cursor-pointer whitespace-nowrap ${
                  active
                    ? 'text-[var(--tv-text-primary)] font-semibold'
                    : 'text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)] font-medium'
                }`}
              >
                {tab.label}
                {active && (
                  <span className="absolute bottom-0 left-0 right-0 h-[2px] bg-[var(--tv-accent)] rounded-t" />
                )}
              </button>
            );
          })}
        </div>

        {/* Symbol Rows */}
        <div ref={listRef} className="flex-1 min-h-0 overflow-y-auto overscroll-contain divide-y divide-[var(--tv-border-subtle)]">
          {filtered.length === 0 ? (
            <div className="py-12 text-center text-[13px] text-[var(--tv-text-muted)]">
              No symbols match your criteria
            </div>
          ) : (
            filtered.map((item, index) => {
              const isCurrent = item.symbol === activeSymbol;
              return (
                <div
                  key={item.symbol.toUpperCase()}
                  data-row-index={index}
                  className={`px-5 py-2.5 flex items-center justify-between gap-3 hover:bg-[var(--tv-bg-hover)]/75 transition-colors ${index === activeIndex ? 'bg-[var(--tv-bg-hover)]' : ''}`}
                  onMouseMove={() => index !== activeIndex && setActiveIndex(index)}
                >
                  <button
                    type="button"
                    onClick={() => selectSymbol(item.symbol)}
                    className="flex-1 min-w-0 flex items-center gap-3 text-left cursor-pointer"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-semibold text-[13px] text-[var(--tv-text-primary)]">
                          {item.symbol}
                        </span>
                        {isCurrent && (
                          <span className="text-[10.5px] font-medium text-[var(--tv-accent)]">
                            Â· Active
                          </span>
                        )}
                      </div>
                      <div className="text-[11.5px] text-[var(--tv-text-muted)] truncate mt-0.5">
                        {item.name}
                      </div>
                    </div>
                  </button>

                  <div className="flex items-center gap-2.5 shrink-0">
                    <span className="text-[10.5px] uppercase tracking-wider text-[var(--tv-text-muted)]">
                      {item.assetClass}
                    </span>
                    <span className="text-[11px] font-mono text-[var(--tv-text-secondary)]">
                      {item.exchange}
                    </span>
                    {!isCurrent && (
                      <button
                        type="button"
                        title={`Compare ${item.symbol}`}
                        aria-label={`Compare ${item.symbol}`}
                        onClick={() => {
                          addCompareSymbol(item.symbol);
                          setSymbolSearchOpen(false);
                        }}
                        className="h-7 px-2.5 rounded-[5px] border border-[var(--tv-border)] hover:border-[var(--tv-accent)] text-[var(--tv-text-secondary)] hover:text-[var(--tv-accent)] flex items-center gap-1 text-[11px] transition-colors cursor-pointer"
                      >
                        <GitCompare className="w-3 h-3" />
                        Compare
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
