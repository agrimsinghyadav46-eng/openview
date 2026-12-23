import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  LayoutGrid,
  Plug,
  RefreshCw,
  ScatterChart,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import {
  buildHeatmapSnapshot,
  computeSquarifiedTreemap,
  getHeatmapTilePalette,
  type RawHeatmapInstrumentInput,
} from '../../../shared/heatmapAnalytics';
import type {
  AssetClass,
  FeedStatus,
  HeatmapColorMode,
  HeatmapInstrument,
  HeatmapSizeMode,
  MarketHeatmapResponse,
  VolatilityClusterLevel,
} from '../../../shared/types';
import { apiClient } from '../../lib/apiClient';
import { useWorkspaceStore } from '../../state/workspaceStore';
import { VolatilityClusterPlot } from './VolatilityClusterPlot';

type HeatmapViewMode = 'treemap' | 'matrix';

const ASSET_FILTER_OPTIONS: ReadonlyArray<{ id: AssetClass | 'all'; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'stocks', label: 'Equities' },
  { id: 'metals', label: 'Metals' },
  { id: 'crypto', label: 'Crypto' },
  { id: 'indices', label: 'Indices' },
  { id: 'forex', label: 'FX' },
];

const CLUSTER_LABELS: Record<VolatilityClusterLevel, string> = {
  compressed: 'Compressed',
  normal: 'Normal',
  elevated: 'Elevated',
  extreme: 'Extreme',
};

function formatPrice(value: number, precision: number): string {
  return value.toFixed(Math.max(2, Math.min(4, precision)));
}

function formatWeight(usd: number): string {
  if (usd >= 1e12) return `$${(usd / 1e12).toFixed(2)}T`;
  if (usd >= 1e9) return `$${(usd / 1e9).toFixed(0)}B`;
  return `$${(usd / 1e6).toFixed(0)}M`;
}

function isInstrumentUnavailable(inst: HeatmapInstrument): boolean {
  return (
    inst.feedStatus === 'unavailable' ||
    inst.hasLivePrice === false ||
    !Number.isFinite(inst.price) ||
    inst.price <= 0
  );
}

function formatClockHMS(tsMs: number | null | undefined): string | null {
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

export function MarketHeatmapDashboard() {
  const theme = useWorkspaceStore((s) => s.theme);
  const liveMarketData = useWorkspaceStore((s) => s.liveMarketData);
  const watchlist = useWorkspaceStore((s) => s.watchlist);
  const currentSymbol = useWorkspaceStore((s) => s.symbol);
  const setSymbol = useWorkspaceStore((s) => s.setSymbol);
  const setActiveWorkspaceView = useWorkspaceStore((s) => s.setActiveWorkspaceView);
  const setActiveRightTab = useWorkspaceStore((s) => s.setActiveRightTab);
  const setConnectionsModalOpen = useWorkspaceStore((s) => s.setConnectionsModalOpen);

  const [snapshot, setSnapshot] = useState<MarketHeatmapResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [viewMode, setViewMode] = useState<HeatmapViewMode>('treemap');
  const [colorMode, setColorMode] = useState<HeatmapColorMode>('performance');
  const [sizeMode, setSizeMode] = useState<HeatmapSizeMode>('weight');
  const [assetFilter, setAssetFilter] = useState<AssetClass | 'all'>('all');
  const [focusedSector, setFocusedSector] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedSymbol, setSelectedSymbol] = useState<string | null>(null);
  const [hoveredTile, setHoveredTile] = useState<HeatmapInstrument | null>(null);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const [canvasSize, setCanvasSize] = useState({ width: 920, height: 560 });

  // Track treemap viewport dimensions for adaptive typography without clipping
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setCanvasSize({ width: rect.width, height: rect.height });
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [viewMode]);

  const fetchSnapshot = useCallback(
    async (opts?: { bypassCache?: boolean; silent?: boolean }) => {
      const silent = opts?.silent === true;
      if (!silent) {
        setRefreshing(true);
      }
      try {
        const res = await apiClient.getMarketHeatmap({
          assetClass: 'all',
          live: liveMarketData,
          refresh: opts?.bypassCache,
        });
        setSnapshot(res);
        setErrorMsg(null);
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Unable to load live market heatmap.');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [liveMarketData],
  );

  useEffect(() => {
    void fetchSnapshot();
  }, [fetchSnapshot]);

  // Continuous live refresh every 6s when visible
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void fetchSnapshot({ silent: true });
      }
    }, 6_000);
    return () => window.clearInterval(timer);
  }, [fetchSnapshot]);

  // Merge sub-second SSE watchlist ticks into the heatmap snapshot for real-time responsiveness
  const liveSnapshot = useMemo<MarketHeatmapResponse | null>(() => {
    if (!snapshot) return null;
    if (watchlist.length === 0) return snapshot;

    const wlMap = new Map(watchlist.map((w) => [w.symbol.toUpperCase(), w]));
    let anyPatched = false;
    const rawInputs: RawHeatmapInstrumentInput[] = snapshot.instruments.map((inst) => {
      const wl = wlMap.get(inst.symbol.toUpperCase());
      const wlHasLive =
        Boolean(wl) &&
        wl!.feedStatus !== 'unavailable' &&
        wl!.hasLivePrice !== false &&
        Number.isFinite(wl!.last) &&
        wl!.last > 0;

      if (!wlHasLive || !wl) {
        return {
          symbol: inst.symbol,
          name: inst.name,
          exchange: inst.exchange,
          assetClass: inst.assetClass,
          sector: inst.sector,
          price: inst.price,
          change: inst.change,
          changePercent: inst.changePercent,
          dayHigh: inst.dayHigh,
          dayLow: inst.dayLow,
          volume: inst.volume,
          avgVolume30d: inst.avgVolume30d,
          marketCap: inst.marketCap,
          baselineVolPct: inst.baselineVolPct > 0 ? inst.baselineVolPct : undefined,
          baselineSource: inst.baselineSource,
          precision: inst.precision,
          feedStatus: inst.feedStatus,
          feedProvider: inst.feedProvider,
          feedReason: inst.feedReason,
          staleSince: inst.staleSince,
          hasLivePrice: inst.hasLivePrice,
        };
      }
      anyPatched = true;
      const liveHigh =
        wl.dayHigh !== undefined && wl.dayHigh > 0
          ? Math.max(wl.dayHigh, wl.last)
          : inst.dayHigh > 0
            ? Math.max(inst.dayHigh, wl.last)
            : wl.last;
      const liveLow =
        wl.dayLow !== undefined && wl.dayLow > 0
          ? Math.min(wl.dayLow, wl.last)
          : inst.dayLow > 0
            ? Math.min(inst.dayLow, wl.last)
            : wl.last;
      const nextStatus: FeedStatus =
        wl.feedStatus ?? (inst.feedStatus === 'unavailable' ? 'live' : inst.feedStatus);
      return {
        symbol: inst.symbol,
        name: inst.name,
        exchange: inst.exchange,
        assetClass: inst.assetClass,
        sector: inst.sector,
        price: wl.last,
        change: wl.change,
        changePercent: wl.changePercent,
        dayHigh: liveHigh,
        dayLow: liveLow,
        volume: wl.volume > 0 ? wl.volume : inst.volume,
        avgVolume30d: wl.avgVolume30d > 0 ? wl.avgVolume30d : inst.avgVolume30d,
        marketCap: inst.marketCap,
        baselineVolPct: inst.baselineVolPct > 0 ? inst.baselineVolPct : undefined,
        baselineSource: inst.baselineSource,
        precision: inst.precision,
        feedStatus: nextStatus,
        feedProvider: wl.feedProvider ?? inst.feedProvider,
        feedReason: nextStatus === 'live' ? undefined : (wl.feedReason ?? inst.feedReason),
        staleSince: nextStatus === 'live' ? null : (wl.staleSince ?? inst.staleSince),
        hasLivePrice: true,
      };
    });

    if (!anyPatched) return snapshot;
    return buildHeatmapSnapshot(rawInputs, {
      updatedAt: snapshot.updatedAt,
      feedReason: snapshot.feedReason,
      staleSince: snapshot.staleSince,
      cached: snapshot.cached,
    });
  }, [snapshot, watchlist]);

  // Apply asset class, focused sector, and search filters
  const filteredInstruments = useMemo(() => {
    if (!liveSnapshot) return [];
    const q = searchQuery.trim().toLowerCase();
    return liveSnapshot.instruments.filter((inst) => {
      if (assetFilter !== 'all' && inst.assetClass !== assetFilter) return false;
      if (focusedSector && inst.sectorGroup !== focusedSector) return false;
      if (q) {
        const hit =
          inst.symbol.toLowerCase().includes(q) ||
          inst.name.toLowerCase().includes(q) ||
          inst.sectorGroup.toLowerCase().includes(q);
        if (!hit) return false;
      }
      return true;
    });
  }, [liveSnapshot, assetFilter, focusedSector, searchQuery]);

  // Compute active selected instrument (defaults to top opportunity or first live instrument)
  const selectedInstrument = useMemo(() => {
    if (!liveSnapshot) return null;
    if (selectedSymbol) {
      const found = liveSnapshot.instruments.find((i) => i.symbol === selectedSymbol);
      if (found) return found;
    }
    const currentHit = filteredInstruments.find((i) => i.symbol === currentSymbol);
    if (currentHit) return currentHit;
    return (
      liveSnapshot.opportunities[0] ??
      filteredInstruments.find((i) => !isInstrumentUnavailable(i)) ??
      filteredInstruments[0] ??
      liveSnapshot.instruments[0] ??
      null
    );
  }, [liveSnapshot, selectedSymbol, filteredInstruments, currentSymbol]);

  // Compute nested Squarified Treemap layout (Sector containers -> Instrument tiles)
  const sectorLayout = useMemo(() => {
    if (filteredInstruments.length === 0) return [];
    const bySector = new Map<string, HeatmapInstrument[]>();
    for (const inst of filteredInstruments) {
      const arr = bySector.get(inst.sectorGroup) ?? [];
      arr.push(inst);
      bySector.set(inst.sectorGroup, arr);
    }

    const tileValue = (inst: HeatmapInstrument): number => {
      if (sizeMode === 'equal') return 1;
      if (sizeMode === 'volatility') {
        if (isInstrumentUnavailable(inst)) return 0.5;
        return Math.max(0.25, inst.volatilityRatio * inst.realizedVolPct);
      }
      // Dampen ultra-large caps slightly (^0.72) so mega-caps remain dominant while mid-caps stay readable
      return Math.pow(Math.max(1e9, inst.weightUsd), 0.72);
    };

    const sectorEntries = Array.from(bySector.entries()).map(([sectorGroup, items]) => {
      const totalVal = items.reduce((s, x) => s + tileValue(x), 0);
      const pricedItems = items.filter((x) => !isInstrumentUnavailable(x));
      const hasLiveData = pricedItems.length > 0;
      const totalW = pricedItems.reduce((s, x) => s + x.weightUsd, 0) || 1;
      const weightedChg = hasLiveData
        ? pricedItems.reduce((s, x) => s + x.changePercent * x.weightUsd, 0) / totalW
        : 0;
      const avgVolRatio = hasLiveData
        ? pricedItems.reduce((s, x) => s + x.volatilityRatio, 0) / pricedItems.length
        : 0;
      return {
        id: sectorGroup,
        sectorGroup,
        items,
        value: totalVal,
        weightedChg,
        avgVolRatio,
        hasLiveData,
        liveCount: pricedItems.length,
      };
    });

    const outerNodes = computeSquarifiedTreemap(sectorEntries, {
      x: 0,
      y: 0,
      width: 100,
      height: 100,
    });

    return outerNodes.map((sectorNode) => {
      const innerItems = sectorNode.item.items.map((inst) => ({
        id: inst.symbol,
        value: tileValue(inst),
        inst,
      }));
      const innerNodes = computeSquarifiedTreemap(innerItems, {
        x: 0,
        y: 0,
        width: 100,
        height: 100,
      });
      return {
        ...sectorNode,
        tiles: innerNodes,
      };
    });
  }, [filteredInstruments, sizeMode]);

  const handleOpenChart = useCallback(
    async (sym: string) => {
      setActiveWorkspaceView('chart');
      await setSymbol(sym);
    },
    [setActiveWorkspaceView, setSymbol],
  );

  const handleAskAgent = useCallback(
    async (sym: string) => {
      setActiveWorkspaceView('chart');
      setActiveRightTab('ai');
      await setSymbol(sym);
    },
    [setActiveRightTab, setActiveWorkspaceView, setSymbol],
  );

  const breadth = liveSnapshot?.breadth;
  const totalInstrumentCount = liveSnapshot?.instruments.length ?? 0;
  const pricedInstrumentCount = useMemo(
    () => (liveSnapshot?.instruments ?? []).filter((i) => !isInstrumentUnavailable(i)).length,
    [liveSnapshot],
  );
  const rolling30dCount = useMemo(
    () =>
      (liveSnapshot?.instruments ?? []).filter((i) => i.baselineSource === 'rolling_30d').length,
    [liveSnapshot],
  );
  const heatmapFeedStatus: FeedStatus = useMemo(() => {
    if (!liveSnapshot) return 'reconnecting';
    if (liveSnapshot.feedStatus) return liveSnapshot.feedStatus;
    if (pricedInstrumentCount === 0) return 'unavailable';
    if (liveSnapshot.instruments.some((i) => i.feedStatus === 'live' && !isInstrumentUnavailable(i))) {
      return 'live';
    }
    if (liveSnapshot.instruments.some((i) => i.feedStatus === 'reconnecting')) {
      return 'reconnecting';
    }
    return 'delayed';
  }, [liveSnapshot, pricedInstrumentCount]);

  const heatmapStaleSince = useMemo(() => {
    if (liveSnapshot?.staleSince) return liveSnapshot.staleSince;
    const delayedInst = liveSnapshot?.instruments.find(
      (i) => (i.feedStatus === 'delayed' || i.feedStatus === 'reconnecting') && i.staleSince,
    );
    return delayedInst?.staleSince ?? null;
  }, [liveSnapshot]);
  const heatmapStaleClock = formatClockHMS(heatmapStaleSince);

  const advDeclTotal = (breadth?.advancing ?? 0) + (breadth?.declining ?? 0);
  const advPct = advDeclTotal > 0 ? Math.round(((breadth?.advancing ?? 0) / advDeclTotal) * 100) : 50;
  const updatedTimeStr = liveSnapshot?.updatedAt
    ? new Date(liveSnapshot.updatedAt).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      })
    : '—';

  const dayRangePos = useMemo(() => {
    if (!selectedInstrument || isInstrumentUnavailable(selectedInstrument)) return 50;
    const span = selectedInstrument.dayHigh - selectedInstrument.dayLow;
    if (span <= 1e-9) return 50;
    return Math.max(2, Math.min(98, ((selectedInstrument.price - selectedInstrument.dayLow) / span) * 100));
  }, [selectedInstrument]);

  const selectedUnavailable = selectedInstrument
    ? isInstrumentUnavailable(selectedInstrument)
    : false;
  const selectedStaleClock = formatClockHMS(selectedInstrument?.staleSince);

  return (
    <div
      data-testid="market-heatmap-dashboard"
      className="flex-1 min-h-0 flex flex-col bg-[var(--tv-bg-canvas)] text-[var(--tv-text-primary)] overflow-hidden"
    >
      {/* Row 1: Calm Institutional Command Strip */}
      <div className="min-h-[44px] px-4 py-1.5 border-b border-[var(--tv-border)] bg-[var(--tv-bg-panel)] flex flex-wrap items-center justify-between gap-2.5 shrink-0">
        {/* Left: View, Color Metric & Sizing Segmented Controls */}
        <div className="flex items-center gap-2 flex-wrap">
          <div
            className="flex items-center p-[2px] rounded-[7px] bg-[var(--tv-bg-canvas)] border border-[var(--tv-border)]"
            role="group"
            aria-label="Heatmap visualization mode"
          >
            <button
              type="button"
              data-testid="heatmap-view-treemap"
              onClick={() => setViewMode('treemap')}
              className={`h-[24px] px-2.5 rounded-[5px] text-[11.5px] flex items-center gap-1.5 whitespace-nowrap transition-colors cursor-pointer ${
                viewMode === 'treemap'
                  ? 'bg-[var(--tv-bg-active)] text-[var(--tv-text-primary)] font-semibold'
                  : 'text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)] font-medium'
              }`}
            >
              <LayoutGrid className="w-3 h-3" />
              <span>Sector Map</span>
            </button>
            <button
              type="button"
              data-testid="heatmap-view-matrix"
              onClick={() => setViewMode('matrix')}
              className={`h-[24px] px-2.5 rounded-[5px] text-[11.5px] flex items-center gap-1.5 whitespace-nowrap transition-colors cursor-pointer ${
                viewMode === 'matrix'
                  ? 'bg-[var(--tv-bg-active)] text-[var(--tv-text-primary)] font-semibold'
                  : 'text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)] font-medium'
              }`}
            >
              <ScatterChart className="w-3 h-3" />
              <span>Volatility Matrix</span>
            </button>
          </div>

          {viewMode === 'treemap' && (
            <div
              className="flex items-center p-[2px] rounded-[7px] bg-[var(--tv-bg-canvas)] border border-[var(--tv-border)]"
              role="group"
              aria-label="Heatmap color encoding"
            >
              <button
                type="button"
                data-testid="heatmap-color-performance"
                onClick={() => setColorMode('performance')}
                className={`h-[24px] px-2.5 rounded-[5px] text-[11.5px] whitespace-nowrap transition-colors cursor-pointer ${
                  colorMode === 'performance'
                    ? 'bg-[var(--tv-bg-active)] text-[var(--tv-text-primary)] font-semibold'
                    : 'text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)] font-medium'
                }`}
              >
                Performance
              </button>
              <button
                type="button"
                data-testid="heatmap-color-volatility"
                onClick={() => setColorMode('volatility')}
                className={`h-[24px] px-2.5 rounded-[5px] text-[11.5px] whitespace-nowrap transition-colors cursor-pointer ${
                  colorMode === 'volatility'
                    ? 'bg-[var(--tv-bg-active)] text-[var(--tv-text-primary)] font-semibold'
                    : 'text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)] font-medium'
                }`}
              >
                Volatility
              </button>
            </div>
          )}

          {viewMode === 'treemap' && (
            <div
              className="hidden xl:flex items-center p-[2px] rounded-[7px] bg-[var(--tv-bg-canvas)] border border-[var(--tv-border)]"
              role="group"
              aria-label="Tile sizing metric"
            >
              {(
                [
                  ['weight', 'Cap Weight'],
                  ['volatility', 'Vol Size'],
                  ['equal', 'Equal'],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  data-testid={`heatmap-size-${id}`}
                  onClick={() => setSizeMode(id)}
                  className={`h-[24px] px-2 rounded-[5px] text-[11px] whitespace-nowrap transition-colors cursor-pointer ${
                    sizeMode === id
                      ? 'bg-[var(--tv-bg-active)] text-[var(--tv-text-primary)] font-semibold'
                      : 'text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)] font-medium'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Right: Asset Class Filter + Search + Refresh */}
        <div className="flex items-center gap-2">
          <div className="hidden md:flex items-center gap-0.5" role="group" aria-label="Asset class filter">
            {ASSET_FILTER_OPTIONS.map((opt) => {
              const active = assetFilter === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  data-testid={`heatmap-filter-${opt.id}`}
                  onClick={() => {
                    setAssetFilter(opt.id);
                    setFocusedSector(null);
                  }}
                  className={`h-[26px] px-2 rounded-[5px] text-[11.5px] whitespace-nowrap transition-colors cursor-pointer ${
                    active
                      ? 'bg-[var(--tv-bg-active)] text-[var(--tv-text-primary)] font-semibold'
                      : 'text-[var(--tv-text-muted)] hover:bg-[var(--tv-bg-hover)] hover:text-[var(--tv-text-primary)] font-medium'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          <div className="relative flex items-center">
            <Search className="w-3.5 h-3.5 text-[var(--tv-text-muted)] absolute left-2.5 pointer-events-none" />
            <input
              type="text"
              data-testid="heatmap-search-input"
              aria-label="Filter heatmap tickers or sectors"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter ticker…"
              className="h-[28px] w-[142px] pl-7 pr-6 rounded-[6px] bg-[var(--tv-bg-canvas)] border border-[var(--tv-border)] text-[11.5px] text-[var(--tv-text-primary)] placeholder:text-[var(--tv-text-muted)] focus:outline-none focus:border-[var(--tv-border-strong)]"
            />
            {searchQuery && (
              <button
                type="button"
                aria-label="Clear heatmap filter"
                onClick={() => setSearchQuery('')}
                className="absolute right-1.5 text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)] cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>

          <button
            type="button"
            data-testid="heatmap-refresh-btn"
            aria-label="Refresh heatmap quotes"
            title={`Last updated ${updatedTimeStr}`}
            onClick={() => void fetchSnapshot({ bypassCache: true })}
            className="h-[28px] px-2 rounded-[6px] border border-[var(--tv-border)] bg-[var(--tv-bg-elevated)] hover:bg-[var(--tv-bg-hover)] text-[11px] font-mono text-[var(--tv-text-secondary)] flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
          >
            <RefreshCw className={`w-3 h-3 ${refreshing ? 'animate-spin' : ''}`} />
            <span className="hidden sm:inline tabular-nums">{updatedTimeStr}</span>
          </button>
        </div>
      </div>

      {/* Row 2: Unboxed Market Breadth, Feed Health & Volatility Regime Strip */}
      <div className="h-[38px] px-4 border-b border-[var(--tv-border)] bg-[var(--tv-bg-canvas)] flex items-center justify-between gap-4 text-[11.5px] shrink-0 overflow-x-auto no-scrollbar">
        <div className="flex items-center gap-4 shrink-0">
          {/* Explicit Heatmap Feed Health Summary */}
          <div
            data-testid="heatmap-feed-status"
            title={
              liveSnapshot?.feedReason ??
              `${pricedInstrumentCount} of ${totalInstrumentCount} instruments receiving market data`
            }
            className="flex items-center gap-1.5"
          >
            <span
              className={`w-[6px] h-[6px] rounded-full shrink-0 ${
                heatmapFeedStatus === 'live'
                  ? 'bg-[var(--tv-bull)]'
                  : heatmapFeedStatus === 'delayed'
                    ? 'bg-[var(--tv-warn)]'
                    : heatmapFeedStatus === 'reconnecting'
                      ? 'bg-[var(--tv-warn)] animate-pulse'
                      : 'bg-[var(--tv-bear)]'
              }`}
            />
            <span
              className={`font-medium ${
                heatmapFeedStatus === 'delayed' || heatmapFeedStatus === 'reconnecting'
                  ? 'text-[var(--tv-warn)]'
                  : heatmapFeedStatus === 'unavailable'
                    ? 'text-[var(--tv-bear)]'
                    : 'text-[var(--tv-text-primary)]'
              }`}
            >
              {heatmapFeedStatus === 'live'
                ? 'Live'
                : heatmapFeedStatus === 'delayed'
                  ? heatmapStaleClock
                    ? `Delayed · ${heatmapStaleClock}`
                    : 'Delayed'
                  : heatmapFeedStatus === 'reconnecting'
                    ? 'Reconnecting'
                    : 'Unavailable'}
            </span>
            {totalInstrumentCount > 0 && (
              <span className="font-mono text-[10.5px] tabular-nums text-[var(--tv-text-muted)]">
                ({pricedInstrumentCount}/{totalInstrumentCount})
              </span>
            )}
          </div>

          <div className="tv-divider-v" />

          {/* Breadth Bar */}
          <div className="flex items-center gap-2.5">
            <span className="text-[var(--tv-text-muted)]">Breadth</span>
            <div
              className={`w-[74px] h-[5px] rounded-full overflow-hidden ${
                pricedInstrumentCount > 0 && advDeclTotal > 0
                  ? 'bg-[var(--tv-bear)]/35'
                  : 'bg-[var(--tv-bg-active)]'
              }`}
            >
              {pricedInstrumentCount > 0 && advDeclTotal > 0 && (
                <div
                  className="h-full bg-[var(--tv-bull)] transition-all duration-300"
                  style={{ width: `${advPct}%` }}
                />
              )}
            </div>
            <span className="font-mono tabular-nums text-[var(--tv-text-secondary)]">
              <span className="text-[var(--tv-bull)]">{breadth?.advancing ?? 0}</span>
              <span className="text-[var(--tv-text-muted)] mx-1">/</span>
              <span className="text-[var(--tv-bear)]">{breadth?.declining ?? 0}</span>
            </span>
          </div>

          <div className="tv-divider-v" />

          {/* Weighted Index Move */}
          <div className="flex items-center gap-1.5">
            <span className="text-[var(--tv-text-muted)]">Weighted</span>
            {pricedInstrumentCount > 0 ? (
              <span
                className={`font-mono font-semibold tabular-nums ${
                  (breadth?.weightedChangePercent ?? 0) >= 0
                    ? 'text-[var(--tv-bull)]'
                    : 'text-[var(--tv-bear)]'
                }`}
              >
                {(breadth?.weightedChangePercent ?? 0) >= 0 ? '+' : ''}
                {(breadth?.weightedChangePercent ?? 0).toFixed(2)}%
              </span>
            ) : (
              <span className="font-mono tabular-nums text-[var(--tv-text-muted)]">—</span>
            )}
          </div>

          <div className="tv-divider-v" />

          {/* Volatility Clusters Count + 30D Realized Vol Indicator */}
          <div className="flex items-center gap-1.5">
            <span className="text-[var(--tv-text-muted)]">Vol Clusters</span>
            {pricedInstrumentCount > 0 ? (
              <>
                <span className="font-mono tabular-nums text-[var(--tv-text-primary)]">
                  {(breadth?.elevatedCount ?? 0) + (breadth?.extremeCount ?? 0)} active
                </span>
                <span className="text-[var(--tv-text-muted)] font-mono text-[10.5px] tabular-nums">
                  · avg {(breadth?.avgVolatilityRatio ?? 0).toFixed(2)}×
                </span>
              </>
            ) : (
              <span className="font-mono tabular-nums text-[var(--tv-text-muted)]">—</span>
            )}
            <span
              data-testid="heatmap-vol-baseline-badge"
              title={
                rolling30dCount > 0
                  ? `${rolling30dCount} instruments calibrated against rolling 30-day realized daily volatility`
                  : 'Rolling 30-day realized volatility baseline computed from stored daily history'
              }
              className="hidden sm:inline-flex items-center px-1.5 py-[1px] rounded-[4px] border border-[var(--tv-border)] bg-[var(--tv-bg-panel)] font-mono text-[10px] text-[var(--tv-text-muted)]"
            >
              30D Realized Vol
            </span>
          </div>

          {focusedSector && (
            <>
              <div className="tv-divider-v" />
              <button
                type="button"
                onClick={() => setFocusedSector(null)}
                className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--tv-text-primary)] hover:opacity-80 cursor-pointer"
              >
                <span>Sector: {focusedSector}</span>
                <X className="w-3 h-3 text-[var(--tv-text-muted)]" />
              </button>
            </>
          )}
        </div>

        {/* Continuous Color Scale Legend */}
        <div className="hidden lg:flex items-center gap-2 shrink-0 text-[10.5px] font-mono text-[var(--tv-text-muted)] tabular-nums">
          {colorMode === 'performance' ? (
            <>
              <span>-3%</span>
              <div className="flex items-center gap-[2px]">
                {[-3, -1.8, -0.7, 0, 0.7, 1.8, 3].map((v) => {
                  const p = getHeatmapTilePalette(
                    { changePercent: v, volatilityRatio: 1, volatilityCluster: 'normal' },
                    'performance',
                    theme,
                  );
                  return (
                    <span
                      key={v}
                      className="w-[14px] h-[8px] rounded-[2px]"
                      style={{ backgroundColor: p.bg }}
                    />
                  );
                })}
              </div>
              <span>+3%</span>
            </>
          ) : (
            <>
              <span>0.5×</span>
              <div className="flex items-center gap-[2px]">
                {[0.5, 0.9, 1.25, 1.55, 2.0].map((v) => {
                  const p = getHeatmapTilePalette(
                    { changePercent: 0, volatilityRatio: v, volatilityCluster: 'normal' },
                    'volatility',
                    theme,
                  );
                  return (
                    <span
                      key={v}
                      className="w-[16px] h-[8px] rounded-[2px]"
                      style={{ backgroundColor: p.bg }}
                    />
                  );
                })}
              </div>
              <span>2.0×+</span>
            </>
          )}
        </div>
      </div>

      {/* Main Split Workspace: Primary Heatmap Canvas + Right Inspector/Leaderboard Rail */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        {/* Left/Center Focal Visualization */}
        <div ref={containerRef} className="flex-1 min-w-0 min-h-0 p-3 relative overflow-hidden">
          {errorMsg && (
            <div className="mb-2 px-3 py-2 rounded-[7px] border border-[var(--tv-bear)]/40 bg-[var(--tv-bear)]/10 text-[var(--tv-bear)] text-[12px] flex items-center justify-between">
              <span>{errorMsg}</span>
              <button
                type="button"
                onClick={() => void fetchSnapshot({ bypassCache: true })}
                className="underline font-medium cursor-pointer"
              >
                Retry
              </button>
            </div>
          )}

          {loading && !liveSnapshot ? (
            <div className="w-full h-full grid grid-cols-4 grid-rows-3 gap-2">
              {Array.from({ length: 12 }).map((_, idx) => (
                <div
                  key={idx}
                  className="rounded-[6px] border border-[var(--tv-border)] bg-[var(--tv-bg-panel)] animate-pulse"
                />
              ))}
            </div>
          ) : filteredInstruments.length === 0 ? (
            <div className="w-full h-full rounded-[8px] border border-[var(--tv-border)] bg-[var(--tv-bg-panel)] flex flex-col items-center justify-center gap-2 text-center p-6">
              <div className="text-[13px] font-semibold text-[var(--tv-text-primary)]">
                No instruments match your current filter
              </div>
              <p className="text-[12px] text-[var(--tv-text-muted)]">
                Clear your search query or switch back to All asset classes.
              </p>
              <button
                type="button"
                onClick={() => {
                  setAssetFilter('all');
                  setFocusedSector(null);
                  setSearchQuery('');
                }}
                className="mt-1 h-[30px] px-3.5 rounded-[7px] bg-[var(--tv-cta-bg)] text-[var(--tv-cta-text)] text-[12px] font-semibold cursor-pointer"
              >
                Reset Filters
              </button>
            </div>
          ) : viewMode === 'matrix' ? (
            <VolatilityClusterPlot
              instruments={filteredInstruments}
              selectedSymbol={selectedInstrument?.symbol ?? null}
              theme={theme}
              onSelect={(sym) => setSelectedSymbol(sym)}
              onOpenChart={(sym) => void handleOpenChart(sym)}
              onConfigureFeeds={() => setConnectionsModalOpen(true)}
            />
          ) : (
            <div
              data-testid="heatmap-treemap-canvas"
              className="relative w-full h-full rounded-[8px] border border-[var(--tv-border)] bg-[var(--tv-bg-panel)] overflow-hidden"
            >
              {sectorLayout.map((sec) => {
                const secPxW = (sec.width / 100) * canvasSize.width;
                const secPxH = (sec.height / 100) * canvasSize.height;
                const showSectorHeader = secPxH >= 54 && secPxW >= 95;
                const secPos = sec.item.weightedChg >= 0;

                return (
                  <div
                    key={sec.item.sectorGroup}
                    data-testid={`heatmap-sector-${sec.item.sectorGroup}`}
                    style={{
                      left: `${sec.x}%`,
                      top: `${sec.y}%`,
                      width: `${sec.width}%`,
                      height: `${sec.height}%`,
                    }}
                    className="absolute p-[3px]"
                  >
                    <div className="w-full h-full rounded-[6px] border border-[var(--tv-border)] bg-[var(--tv-bg-canvas)] flex flex-col overflow-hidden">
                      {showSectorHeader && (
                        <button
                          type="button"
                          onClick={() =>
                            setFocusedSector((prev) =>
                              prev === sec.item.sectorGroup ? null : sec.item.sectorGroup,
                            )
                          }
                          title={`Click to ${focusedSector === sec.item.sectorGroup ? 'show all sectors' : `focus ${sec.item.sectorGroup}`}`}
                          className="h-[22px] px-2 shrink-0 border-b border-[var(--tv-border-subtle)] bg-[var(--tv-bg-panel)] hover:bg-[var(--tv-bg-hover)] flex items-center justify-between gap-2 text-[10.5px] transition-colors cursor-pointer"
                        >
                          <span className="font-semibold text-[var(--tv-text-primary)] truncate">
                            {sec.item.sectorGroup}
                          </span>
                          <span className="flex items-center gap-1.5 font-mono tabular-nums shrink-0">
                            {sec.item.hasLiveData ? (
                              <>
                                <span className={secPos ? 'text-[var(--tv-bull)]' : 'text-[var(--tv-bear)]'}>
                                  {secPos ? '+' : ''}
                                  {sec.item.weightedChg.toFixed(2)}%
                                </span>
                                {secPxW >= 185 && (
                                  <span className="text-[9.5px] text-[var(--tv-text-muted)]">
                                    {sec.item.avgVolRatio.toFixed(1)}×
                                  </span>
                                )}
                              </>
                            ) : (
                              <span className="text-[9.5px] text-[var(--tv-text-muted)]">
                                No Feed
                              </span>
                            )}
                          </span>
                        </button>
                      )}

                      <div className="relative flex-1 min-h-0">
                        {sec.tiles.map((tile) => {
                          const inst = tile.item.inst;
                          const unavailable = isInstrumentUnavailable(inst);
                          const isDelayed =
                            !unavailable &&
                            (inst.feedStatus === 'delayed' || inst.feedStatus === 'reconnecting');
                          const palette = getHeatmapTilePalette(inst, colorMode, theme);
                          const isSelected = selectedInstrument?.symbol === inst.symbol;
                          const tilePxW = (tile.width / 100) * Math.max(0, secPxW - 8);
                          const tilePxH =
                            (tile.height / 100) * Math.max(0, secPxH - (showSectorHeader ? 30 : 8));
                          const isLarge = tilePxW >= 120 && tilePxH >= 74;
                          const isMedium = tilePxW >= 68 && tilePxH >= 46;
                          const isCompact = tilePxW >= 44 && tilePxH >= 34;
                          const isShortRow = !isCompact && tilePxW >= 82 && tilePxH >= 18;
                          const isVolHot =
                            !unavailable &&
                            (inst.volatilityCluster === 'extreme' ||
                              inst.volatilityCluster === 'elevated');
                          const metricText = unavailable
                            ? 'No Feed'
                            : colorMode === 'volatility'
                              ? `${inst.volatilityRatio.toFixed(2)}×`
                              : `${inst.changePercent >= 0 ? '+' : ''}${inst.changePercent.toFixed(2)}%`;

                          return (
                            <button
                              key={inst.symbol}
                              type="button"
                              data-testid={`heatmap-tile-${inst.symbol}`}
                              aria-label={
                                unavailable
                                  ? `${inst.symbol} feed unavailable`
                                  : `${inst.symbol} ${inst.changePercent >= 0 ? '+' : ''}${inst.changePercent.toFixed(2)}% volatility ${inst.volatilityRatio.toFixed(2)}x`
                              }
                              onClick={() => setSelectedSymbol(inst.symbol)}
                              onDoubleClick={() => void handleOpenChart(inst.symbol)}
                              onMouseEnter={() => setHoveredTile(inst)}
                              onMouseLeave={() =>
                                setHoveredTile((prev) =>
                                  prev?.symbol === inst.symbol ? null : prev,
                                )
                              }
                              style={{
                                left: `${tile.x}%`,
                                top: `${tile.y}%`,
                                width: `${tile.width}%`,
                                height: `${tile.height}%`,
                              }}
                              className="absolute p-[1.5px] text-left cursor-pointer focus:outline-none group"
                            >
                              <div
                                style={{
                                  backgroundColor: palette.bg,
                                  borderColor: isSelected
                                    ? theme === 'dark'
                                      ? '#f4f4f6'
                                      : '#111114'
                                    : palette.border,
                                }}
                                className={`w-full h-full rounded-[4px] border flex ${
                                  isShortRow
                                    ? 'flex-row items-center justify-center gap-1.5 px-2'
                                    : 'flex-col items-center justify-center px-1.5'
                                } overflow-hidden transition-all duration-150 group-hover:brightness-110 ${
                                  isSelected ? 'ring-1 ring-[var(--tv-text-primary)]' : ''
                                }`}
                              >
                                {isVolHot && (isCompact || isShortRow) && (
                                  <span
                                    className="absolute top-1.5 right-1.5 w-[5px] h-[5px] rounded-full"
                                    style={{
                                      backgroundColor:
                                        inst.volatilityCluster === 'extreme'
                                          ? '#ef4466'
                                          : '#f59e0b',
                                    }}
                                  />
                                )}
                                {!isVolHot && isDelayed && (isCompact || isShortRow) && (
                                  <span
                                    title="Delayed quote"
                                    className="absolute top-1.5 right-1.5 w-[4.5px] h-[4.5px] rounded-full bg-[var(--tv-warn)]"
                                  />
                                )}

                                {isCompact ? (
                                  <>
                                    <span
                                      style={{ color: palette.primaryText }}
                                      className={`font-semibold tracking-[-0.015em] leading-none truncate max-w-full ${
                                        isLarge
                                          ? 'text-[14px]'
                                          : isMedium
                                            ? 'text-[12px]'
                                            : 'text-[10px]'
                                      }`}
                                    >
                                      {tilePxW < 68 && inst.symbol.endsWith('USDT')
                                        ? inst.symbol.replace(/USDT$/, '')
                                        : inst.symbol}
                                    </span>
                                    <span
                                      style={{ color: palette.secondaryText }}
                                      className={`font-mono tabular-nums font-medium leading-tight mt-1 ${
                                        isLarge
                                          ? 'text-[12px]'
                                          : isMedium
                                            ? 'text-[10.5px]'
                                            : 'text-[9.5px]'
                                      }`}
                                    >
                                      {metricText}
                                    </span>
                                    {isLarge && (
                                      <span
                                        style={{ color: palette.secondaryText }}
                                        className="font-mono tabular-nums text-[10px] opacity-80 mt-0.5 truncate max-w-full"
                                      >
                                        {unavailable
                                          ? 'Feed unconfigured'
                                          : `${formatPrice(inst.price, inst.precision)} · ${
                                              isDelayed
                                                ? 'Delayed'
                                                : colorMode === 'volatility'
                                                  ? `${inst.changePercent >= 0 ? '+' : ''}${inst.changePercent.toFixed(2)}%`
                                                  : `${inst.volatilityRatio.toFixed(1)}× vol`
                                            }`}
                                      </span>
                                    )}
                                  </>
                                ) : isShortRow ? (
                                  <>
                                    <span
                                      style={{ color: palette.primaryText }}
                                      className="text-[10px] font-semibold tracking-[-0.015em] leading-none truncate"
                                    >
                                      {inst.symbol}
                                    </span>
                                    <span
                                      style={{ color: palette.secondaryText }}
                                      className="font-mono tabular-nums text-[9.5px] font-medium leading-none shrink-0"
                                    >
                                      {metricText}
                                    </span>
                                  </>
                                ) : (
                                  <span
                                    style={{ color: palette.primaryText }}
                                    className="text-[9px] font-semibold truncate max-w-full"
                                  >
                                    {inst.symbol}
                                  </span>
                                )}
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                );
              })}

              {/* Quiet Floating Hover Detail Bar (Bottom-Left) */}
              {hoveredTile && (
                <div className="pointer-events-none absolute bottom-3 left-3 z-30 px-3 py-2 rounded-[8px] border border-[var(--tv-border-strong)] bg-[var(--tv-bg-elevated)]/95 backdrop-blur-md shadow-[0_14px_36px_rgba(0,0,0,0.4)] text-[11.5px] flex items-center gap-3">
                  <div>
                    <div className="font-semibold text-[var(--tv-text-primary)] leading-tight flex items-center gap-2">
                      <span>{hoveredTile.symbol}</span>
                      <span className="font-normal text-[var(--tv-text-muted)]">
                        {hoveredTile.name}
                      </span>
                      {hoveredTile.feedStatus === 'delayed' && (
                        <span className="text-[10px] font-mono text-[var(--tv-warn)]">Delayed</span>
                      )}
                    </div>
                    {isInstrumentUnavailable(hoveredTile) ? (
                      <div className="text-[10.5px] text-[var(--tv-text-muted)] mt-0.5">
                        Feed Unavailable ·{' '}
                        {hoveredTile.feedReason ??
                          'Configure market data provider in Connections Vault'}
                      </div>
                    ) : (
                      <div className="text-[10.5px] font-mono tabular-nums text-[var(--tv-text-secondary)] mt-0.5">
                        {formatPrice(hoveredTile.price, hoveredTile.precision)} ·{' '}
                        <span
                          className={
                            hoveredTile.changePercent >= 0
                              ? 'text-[var(--tv-bull)]'
                              : 'text-[var(--tv-bear)]'
                          }
                        >
                          {hoveredTile.changePercent >= 0 ? '+' : ''}
                          {hoveredTile.changePercent.toFixed(2)}%
                        </span>{' '}
                        · Vol {hoveredTile.volatilityRatio.toFixed(2)}× (
                        {CLUSTER_LABELS[hoveredTile.volatilityCluster]}) · RVOL{' '}
                        {hoveredTile.rvol.toFixed(2)}×
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Right Integrated Inspector, Sector Leaderboard & Opportunity Radar */}
        <aside
          aria-label="Heatmap inspector and sector leaderboard"
          className="w-[300px] shrink-0 border-l border-[var(--tv-border)] bg-[var(--tv-bg-panel)] flex flex-col min-h-0 overflow-y-auto"
        >
          {/* 1. Selected Instrument Detail */}
          {selectedInstrument && (
            <div
              data-testid="heatmap-inspector"
              className="p-4 border-b border-[var(--tv-border)] shrink-0"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-baseline gap-2">
                    <span className="text-[14px] font-semibold tracking-[-0.015em] text-[var(--tv-text-primary)]">
                      {selectedInstrument.symbol}
                    </span>
                    <span className="text-[10.5px] font-mono text-[var(--tv-text-muted)]">
                      {selectedInstrument.exchange}
                    </span>
                  </div>
                  <div className="text-[11px] text-[var(--tv-text-muted)] truncate mt-0.5">
                    {selectedInstrument.name} · {selectedInstrument.sectorGroup}
                  </div>
                </div>
                {selectedUnavailable ? (
                  <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[5px] border border-[var(--tv-border)] bg-[var(--tv-bg-canvas)] text-[10.5px] font-medium text-[var(--tv-text-secondary)] shrink-0">
                    <span className="w-[5.5px] h-[5.5px] rounded-full bg-[var(--tv-bear)]" />
                    <span>Feed Unavailable</span>
                  </span>
                ) : (
                  <span
                    className={`font-mono text-[12px] font-semibold tabular-nums shrink-0 ${
                      selectedInstrument.changePercent >= 0
                        ? 'text-[var(--tv-bull)]'
                        : 'text-[var(--tv-bear)]'
                    }`}
                  >
                    {selectedInstrument.changePercent >= 0 ? '+' : ''}
                    {selectedInstrument.changePercent.toFixed(2)}%
                  </span>
                )}
              </div>

              <div className="mt-2.5 flex items-baseline justify-between gap-2">
                <span
                  className={`font-mono text-[20px] font-semibold tracking-[-0.03em] tabular-nums leading-none ${
                    selectedUnavailable
                      ? 'text-[var(--tv-text-muted)]'
                      : 'text-[var(--tv-text-primary)]'
                  }`}
                >
                  {selectedUnavailable
                    ? '—'
                    : formatPrice(selectedInstrument.price, selectedInstrument.precision)}
                </span>
                <span className="text-[11px] font-mono text-[var(--tv-text-muted)] tabular-nums">
                  {selectedInstrument.marketCap ?? formatWeight(selectedInstrument.weightUsd)}
                </span>
              </div>

              {selectedUnavailable ? (
                <div
                  data-testid="heatmap-inspector-unavailable"
                  className="mt-3 p-3 rounded-[8px] border border-[var(--tv-border)] bg-[var(--tv-bg-canvas)] flex flex-col gap-2.5"
                >
                  <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--tv-text-primary)]">
                    <span className="w-[6px] h-[6px] rounded-full bg-[var(--tv-bear)]" />
                    <span>Feed Unavailable</span>
                  </div>
                  <p className="text-[11px] leading-relaxed text-[var(--tv-text-muted)]">
                    {selectedInstrument.feedReason ??
                      `No market data provider is configured for ${selectedInstrument.symbol}. Add credentials in Connections Vault to enable live quotes and volatility clustering.`}
                  </p>
                  <button
                    type="button"
                    data-testid="heatmap-configure-provider-btn"
                    onClick={() => setConnectionsModalOpen(true)}
                    className="h-[30px] px-3 rounded-[6px] bg-[var(--tv-cta-bg)] hover:bg-[var(--tv-cta-hover)] text-[var(--tv-cta-text)] text-[11.5px] font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                  >
                    <Plug className="w-3.5 h-3.5" />
                    <span>Configure Provider</span>
                  </button>
                </div>
              ) : (
                <>
                  {(selectedInstrument.feedStatus === 'delayed' ||
                    selectedInstrument.feedStatus === 'reconnecting') && (
                    <div className="mt-2 px-2.5 py-1.5 rounded-[6px] border border-[var(--tv-warn)]/30 bg-[var(--tv-warn)]/10 text-[10.5px] font-mono text-[var(--tv-warn)] flex items-center justify-between gap-2">
                      <span>
                        {selectedInstrument.feedStatus === 'reconnecting'
                          ? 'Reconnecting…'
                          : 'Delayed Feed'}
                      </span>
                      {selectedStaleClock && (
                        <span className="tabular-nums opacity-90">{selectedStaleClock}</span>
                      )}
                    </div>
                  )}

                  {/* Session Day Range Track */}
                  <div className="mt-3">
                    <div className="flex items-center justify-between text-[10px] font-mono text-[var(--tv-text-muted)] tabular-nums mb-1">
                      <span>
                        L {formatPrice(selectedInstrument.dayLow, selectedInstrument.precision)}
                      </span>
                      <span>Day Range</span>
                      <span>
                        H {formatPrice(selectedInstrument.dayHigh, selectedInstrument.precision)}
                      </span>
                    </div>
                    <div className="relative h-[4px] rounded-full bg-[var(--tv-bg-active)]">
                      <span
                        className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-[8px] h-[8px] rounded-full bg-[var(--tv-text-primary)] border border-[var(--tv-bg-panel)]"
                        style={{ left: `${dayRangePos}%` }}
                      />
                    </div>
                  </div>

                  {/* Volatility & Liquidity Readout */}
                  <div className="mt-3 pt-2.5 border-t border-[var(--tv-border-subtle)] grid grid-cols-3 gap-2 text-[11px]">
                    <div>
                      <div className="text-[10px] text-[var(--tv-text-muted)]">Vol Regime</div>
                      <div className="font-semibold text-[var(--tv-text-primary)] mt-0.5">
                        {CLUSTER_LABELS[selectedInstrument.volatilityCluster]}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-[var(--tv-text-muted)]">Vol Ratio</div>
                      <div className="font-mono font-semibold tabular-nums text-[var(--tv-text-primary)] mt-0.5">
                        {selectedInstrument.volatilityRatio.toFixed(2)}×
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-[var(--tv-text-muted)]">Rel Vol</div>
                      <div className="font-mono font-semibold tabular-nums text-[var(--tv-text-primary)] mt-0.5">
                        {selectedInstrument.rvol.toFixed(2)}×
                      </div>
                    </div>
                  </div>

                  <div className="mt-2 flex items-center justify-between text-[10px] font-mono text-[var(--tv-text-muted)] tabular-nums">
                    <span>
                      {selectedInstrument.baselineSource === 'rolling_30d'
                        ? '30D Realized Vol'
                        : 'Class Vol Baseline'}
                    </span>
                    <span>{selectedInstrument.baselineVolPct.toFixed(2)}% / day</span>
                  </div>
                </>
              )}

              {/* Actions */}
              <div className="mt-3.5 flex items-center gap-2">
                <button
                  type="button"
                  data-testid="heatmap-open-chart-btn"
                  onClick={() => void handleOpenChart(selectedInstrument.symbol)}
                  className="flex-1 h-[30px] px-3 rounded-[7px] bg-[var(--tv-cta-bg)] hover:bg-[var(--tv-cta-hover)] text-[var(--tv-cta-text)] text-[11.5px] font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                >
                  <span>Open Chart</span>
                  <ArrowUpRight className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  data-testid="heatmap-ask-agent-btn"
                  onClick={() => void handleAskAgent(selectedInstrument.symbol)}
                  className="h-[30px] px-2.5 rounded-[7px] border border-[var(--tv-border-strong)] bg-[var(--tv-bg-elevated)] hover:bg-[var(--tv-bg-hover)] text-[var(--tv-text-primary)] text-[11.5px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  <Sparkles className="w-3 h-3" />
                  <span>Agent</span>
                </button>
              </div>
            </div>
          )}

          {/* 2. Sector Performance & Volatility Leaderboard */}
          <div className="border-b border-[var(--tv-border)]">
            <div className="px-4 py-2.5 flex items-center justify-between text-[11px] font-medium text-[var(--tv-text-muted)]">
              <span>Sector Performance</span>
              <span className="font-mono text-[10px]">Chg · Vol</span>
            </div>
            <div className="divide-y divide-[var(--tv-border-subtle)]">
              {(liveSnapshot?.sectors ?? []).map((sec) => {
                const unavailableInSector = sec.unavailableCount ?? 0;
                const pricedInSector = Math.max(0, sec.count - unavailableInSector);
                const hasSectorFeed = pricedInSector > 0;
                const pos = sec.weightedChangePercent >= 0;
                const active = focusedSector === sec.sectorGroup;
                const barWidth = Math.min(100, Math.abs(sec.weightedChangePercent) * 28);
                return (
                  <button
                    key={sec.sectorGroup}
                    type="button"
                    data-testid={`heatmap-sector-row-${sec.sectorGroup}`}
                    onClick={() =>
                      setFocusedSector((prev) =>
                        prev === sec.sectorGroup ? null : sec.sectorGroup,
                      )
                    }
                    className={`w-full px-4 py-2 text-left transition-colors cursor-pointer ${
                      active ? 'bg-[var(--tv-bg-active)]' : 'hover:bg-[var(--tv-bg-hover)]/65'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 text-[11.5px]">
                      <span className="font-medium text-[var(--tv-text-primary)] truncate">
                        {sec.sectorGroup}
                      </span>
                      {hasSectorFeed ? (
                        <span className="font-mono tabular-nums shrink-0 flex items-center gap-2">
                          <span className={pos ? 'text-[var(--tv-bull)]' : 'text-[var(--tv-bear)]'}>
                            {pos ? '+' : ''}
                            {sec.weightedChangePercent.toFixed(2)}%
                          </span>
                          <span className="text-[10.5px] text-[var(--tv-text-muted)] min-w-[36px] text-right">
                            {sec.avgVolatilityRatio.toFixed(1)}×
                          </span>
                        </span>
                      ) : (
                        <span className="font-mono text-[10.5px] text-[var(--tv-text-muted)] shrink-0">
                          No Feed
                        </span>
                      )}
                    </div>
                    <div className="mt-1.5 flex items-center justify-between gap-2">
                      <div className="flex-1 h-[3px] rounded-full bg-[var(--tv-bg-elevated)] overflow-hidden">
                        {hasSectorFeed && (
                          <div
                            className={`h-full rounded-full ${
                              pos ? 'bg-[var(--tv-bull)]' : 'bg-[var(--tv-bear)]'
                            }`}
                            style={{ width: `${Math.max(4, barWidth)}%` }}
                          />
                        )}
                      </div>
                      <span className="text-[9.5px] font-mono text-[var(--tv-text-muted)] tabular-nums shrink-0">
                        {hasSectorFeed
                          ? `${sec.advancing}/${pricedInSector} up`
                          : `0/${sec.count} live`}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 3. Live Trading Opportunities (Volatility & Momentum Clusters) */}
          <div className="flex-1 min-h-0">
            <div className="px-4 py-2.5 flex items-center justify-between text-[11px] font-medium text-[var(--tv-text-muted)]">
              <span>Opportunity Radar</span>
              <span className="font-mono text-[10px]">
                {liveSnapshot?.opportunities.length ?? 0} setups
              </span>
            </div>
            {(liveSnapshot?.opportunities ?? []).length === 0 ? (
              <div className="px-4 pb-4 text-[11.5px] text-[var(--tv-text-muted)]">
                {pricedInstrumentCount === 0
                  ? 'No live market feeds active for opportunity scanning. Configure a provider in Connections Vault.'
                  : 'Live markets are currently in normal volatility equilibrium. Click any tile to inspect its chart.'}
              </div>
            ) : (
              <div className="divide-y divide-[var(--tv-border-subtle)]">
                {(liveSnapshot?.opportunities ?? []).slice(0, 6).map((opp) => {
                  const pos = opp.changePercent >= 0;
                  return (
                    <button
                      key={opp.symbol}
                      type="button"
                      data-testid={`heatmap-opportunity-${opp.symbol}`}
                      onClick={() => setSelectedSymbol(opp.symbol)}
                      onDoubleClick={() => void handleOpenChart(opp.symbol)}
                      className="w-full px-4 py-2 hover:bg-[var(--tv-bg-hover)]/65 flex items-center justify-between gap-2 text-left transition-colors cursor-pointer"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="text-[12px] font-semibold text-[var(--tv-text-primary)]">
                            {opp.symbol}
                          </span>
                          <span className="text-[10.5px] text-[var(--tv-text-muted)] truncate">
                            · {opp.opportunityLabel}
                          </span>
                        </div>
                        <div className="text-[10px] font-mono tabular-nums text-[var(--tv-text-muted)] mt-0.5">
                          {opp.sectorGroup} · Vol {opp.volatilityRatio.toFixed(2)}× · RVOL{' '}
                          {opp.rvol.toFixed(1)}×
                        </div>
                      </div>
                      <span
                        className={`font-mono text-[11.5px] font-semibold tabular-nums shrink-0 ${
                          pos ? 'text-[var(--tv-bull)]' : 'text-[var(--tv-bear)]'
                        }`}
                      >
                        {pos ? '+' : ''}
                        {opp.changePercent.toFixed(2)}%
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
