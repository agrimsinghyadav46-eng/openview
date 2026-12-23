import { useEffect, useState } from 'react';
import { ChevronDown, ChevronUp, Eye, EyeOff, Settings, Trash2, X } from 'lucide-react';
import type { IndicatorConfig, Timeframe } from '../../../shared/types';
import { apiClient } from '../../lib/apiClient';
import { formatIndicatorValuesForTime } from '../../lib/indicators';
import {
  useChartAppearanceStore,
  type PrecisionOverride,
} from '../../state/chartAppearanceStore';
import { useWorkspaceStore } from '../../state/workspaceStore';

const TIMEFRAME_SECONDS_LEGEND: Record<Timeframe, number> = {
  '1m': 60,
  '5m': 300,
  '15m': 900,
  '1h': 3600,
  '4h': 14400,
  '1D': 86400,
  '1W': 604800,
  '1M': 2592000,
};

function formatCountdown(timeframe: Timeframe, nowMs: number): string {
  const stepSec = TIMEFRAME_SECONDS_LEGEND[timeframe];
  const remaining = Math.max(0, stepSec - (Math.floor(nowMs / 1000) % stepSec));
  const hrs = Math.floor(remaining / 3600);
  const mins = Math.floor((remaining % 3600) / 60);
  const secs = remaining % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hrs > 0 ? `${pad(hrs)}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

function formatNum(
  val: number,
  precisionHint?: number,
  symbolHint?: string,
  precisionOverride: PrecisionOverride = 'default',
): string {
  if (precisionOverride !== 'default') {
    const dec = Number(precisionOverride);
    if (Number.isFinite(dec) && dec >= 0 && dec <= 5) {
      return val.toFixed(dec);
    }
  }
  const sym = (symbolHint ?? '').toUpperCase();
  if (
    sym.endsWith('JPY') ||
    sym === 'USDINR' ||
    sym === 'XAGUSD' ||
    sym === 'XAGEUR' ||
    sym === 'DXY'
  ) {
    return val.toFixed(3);
  }
  const ref = precisionHint ?? val;
  if (Math.abs(ref) < 10) return val.toFixed(4);
  return val.toFixed(2);
}

function formatVol(vol: number): string {
  if (vol >= 1_000_000_000) return `${(vol / 1_000_000_000).toFixed(2)}B`;
  if (vol >= 1_000_000) return `${(vol / 1_000_000).toFixed(2)}M`;
  if (vol >= 1_000) return `${(vol / 1_000).toFixed(1)}K`;
  return String(vol);
}

function isBrightColor(colorStr: string): boolean {
  const trimmed = colorStr.trim();
  if (trimmed.startsWith('#') && trimmed.length >= 7) {
    const r = parseInt(trimmed.slice(1, 3), 16);
    const g = parseInt(trimmed.slice(3, 5), 16);
    const b = parseInt(trimmed.slice(5, 7), 16);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.65;
    }
  }
  return false;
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

export function ChartLegend() {
  const symbol = useWorkspaceStore((s) => s.symbol);
  const symbolInfo = useWorkspaceStore((s) => s.symbolInfo);
  const timeframe = useWorkspaceStore((s) => s.timeframe);
  const bars = useWorkspaceStore((s) => s.bars);
  const feedStatus = useWorkspaceStore((s) => s.feedStatus);
  const feedProvider = useWorkspaceStore((s) => s.feedProvider);
  const feedReason = useWorkspaceStore((s) => s.feedReason);
  const staleSince = useWorkspaceStore((s) => s.staleSince);
  const lastDataUpdatedAt = useWorkspaceStore((s) => s.lastDataUpdatedAt);
  const hoveredBar = useWorkspaceStore((s) => s.hoveredBar);
  const indicators = useWorkspaceStore((s) => s.indicators);
  const compareSymbols = useWorkspaceStore((s) => s.compareSymbols);
  const showBidAskPill = useWorkspaceStore((s) => s.showBidAskPill);

  const showSymbolTitle = useChartAppearanceStore((s) => s.showSymbolTitle);
  const symbolTitleMode = useChartAppearanceStore((s) => s.symbolTitleMode);
  const showOpenMarketStatus = useChartAppearanceStore((s) => s.showOpenMarketStatus);
  const showOhlcValues = useChartAppearanceStore((s) => s.showOhlcValues);
  const showBarChangeValues = useChartAppearanceStore((s) => s.showBarChangeValues);
  const showVolumeLegend = useChartAppearanceStore((s) => s.showVolumeLegend);
  const showIndicatorTitles = useChartAppearanceStore((s) => s.showIndicatorTitles);
  const showIndicatorArguments = useChartAppearanceStore((s) => s.showIndicatorArguments);
  const showIndicatorValues = useChartAppearanceStore((s) => s.showIndicatorValues);
  const showCountdownToBarClose = useChartAppearanceStore(
    (s) => s.showCountdownToBarClose,
  );
  const precisionOverride = useChartAppearanceStore((s) => s.precisionOverride);
  const colorBasedOnPrevClose = useChartAppearanceStore((s) => s.colorBasedOnPrevClose);
  const backgroundColor = useChartAppearanceStore((s) => s.backgroundColor);

  const toggleIndicatorVisibility = useWorkspaceStore((s) => s.toggleIndicatorVisibility);
  const updateIndicatorParams = useWorkspaceStore((s) => s.updateIndicatorParams);
  const removeIndicator = useWorkspaceStore((s) => s.removeIndicator);
  const removeCompareSymbol = useWorkspaceStore((s) => s.removeCompareSymbol);
  const showVolumeProfile = useWorkspaceStore((s) => s.showVolumeProfile);
  const showSmcOverlay = useWorkspaceStore((s) => s.showSmcOverlay);
  const showSessionsOverlay = useWorkspaceStore((s) => s.showSessionsOverlay);
  const toggleVolumeProfile = useWorkspaceStore((s) => s.toggleVolumeProfile);
  const toggleSmcOverlay = useWorkspaceStore((s) => s.toggleSmcOverlay);
  const toggleSessionsOverlay = useWorkspaceStore((s) => s.toggleSessionsOverlay);
  const setPaperAccount = useWorkspaceStore((s) => s.setPaperAccount);

  const [collapsed, setCollapsed] = useState(false);
  const [orderToast, setOrderToast] = useState<string | null>(null);
  const [editingIndId, setEditingIndId] = useState<string | null>(null);
  const [draftParams, setDraftParams] = useState<Record<string, string>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());

  const marketOpen = symbolInfo?.marketOpen !== false;
  const showCountdown =
    feedStatus === 'live' && marketOpen && showCountdownToBarClose && bars.length > 0;

  useEffect(() => {
    if (!showCountdown) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [showCountdown, timeframe]);

  const countdownLabel = showCountdown ? formatCountdown(timeframe, nowMs) : null;

  const displayBar = hoveredBar ?? bars[bars.length - 1] ?? null;
  const displayIdx = displayBar
    ? bars.findIndex((b) => b.time === displayBar.time)
    : bars.length - 1;
  const prevBar =
    displayIdx > 0 ? bars[displayIdx - 1] : bars[0] ?? displayBar;

  const delta = displayBar && prevBar ? displayBar.close - prevBar.close : 0;
  const deltaPct =
    displayBar && prevBar && prevBar.close > 0 ? (delta / prevBar.close) * 100 : 0;
  const isBull = displayBar
    ? colorBasedOnPrevClose && prevBar && displayIdx > 0
      ? displayBar.close >= prevBar.close
      : displayBar.close >= displayBar.open
    : true;

  const lightCanvas = isBrightColor(backgroundColor);
  const primaryTextClass = lightCanvas
    ? 'text-[#0f172a]'
    : 'text-[var(--tv-text-primary)]';
  const secondaryTextClass = lightCanvas
    ? 'text-[#475569]'
    : 'text-[var(--tv-text-secondary)]';
  const mutedTextClass = lightCanvas
    ? 'text-[#475569]'
    : 'text-[var(--tv-text-muted)]';

  const bullClass = lightCanvas ? 'text-[#047857]' : 'text-[var(--tv-bull)]';
  const bearClass = lightCanvas ? 'text-[#be123c]' : 'text-[var(--tv-bear)]';
  const barColorClass = isBull ? bullClass : bearClass;

  const openParamsEditor = (ind: IndicatorConfig) => {
    if (editingIndId === ind.instanceId) {
      setEditingIndId(null);
      return;
    }
    const next: Record<string, string> = {};
    for (const [k, v] of Object.entries(ind.params)) {
      next[k] = String(v);
    }
    setDraftParams(next);
    setEditingIndId(ind.instanceId);
  };

  const applyParamsEdit = (instanceId: string) => {
    const parsed: Record<string, number> = {};
    for (const [k, raw] of Object.entries(draftParams)) {
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) {
        parsed[k] = n;
      }
    }
    if (Object.keys(parsed).length > 0) {
      updateIndicatorParams(instanceId, parsed);
    }
    setEditingIndId(null);
  };

  const liveBid =
    hoveredBar === null && typeof symbolInfo?.bid === 'number' ? symbolInfo.bid : undefined;
  const liveAsk =
    hoveredBar === null && typeof symbolInfo?.ask === 'number' ? symbolInfo.ask : undefined;
  const hasLiveBidAsk =
    liveBid !== undefined && liveAsk !== undefined && liveBid > 0 && liveAsk >= liveBid;

  const spread = hasLiveBidAsk
    ? Math.max(0, liveAsk - liveBid)
    : displayBar
      ? Math.max(displayBar.close < 10 ? 0.0002 : 0.02, displayBar.close * 0.00025)
      : 0;
  const sellPx = hasLiveBidAsk
    ? liveBid
    : displayBar
      ? displayBar.close - spread / 2
      : 0;
  const buyPx = hasLiveBidAsk
    ? liveAsk
    : displayBar
      ? displayBar.close + spread / 2
      : 0;

  const resolvedStaleMs =
    staleSince ??
    symbolInfo?.staleSince ??
    (displayBar ? displayBar.time * 1000 : null) ??
    (lastDataUpdatedAt ? Date.parse(lastDataUpdatedAt) : null);
  const staleClock = formatClockHMS(resolvedStaleMs);

  const feedBadgeDotClass =
    feedStatus === 'live'
      ? marketOpen
        ? 'bg-[var(--tv-bull)]'
        : 'bg-[var(--tv-text-muted)]'
      : feedStatus === 'delayed'
        ? 'bg-[var(--tv-warn)]'
        : feedStatus === 'reconnecting'
          ? 'bg-[var(--tv-warn)] animate-pulse'
          : 'bg-[var(--tv-bear)]';

  const feedBadgeTextClass =
    feedStatus === 'delayed' || feedStatus === 'reconnecting'
      ? lightCanvas
        ? 'text-[#b45309]'
        : 'text-[var(--tv-warn)]'
      : feedStatus === 'unavailable'
        ? 'text-[var(--tv-bear)]'
        : secondaryTextClass;

  const feedBadgeLabel =
    feedStatus === 'live'
      ? marketOpen
        ? 'Live'
        : 'Closed'
      : feedStatus === 'delayed'
        ? staleClock
          ? `Delayed · last update ${staleClock}`
          : 'Delayed'
        : feedStatus === 'reconnecting'
          ? staleClock
            ? `Reconnecting… · last update ${staleClock}`
            : 'Reconnecting…'
          : 'Feed Unavailable';

  const feedBadgeTitle =
    feedStatus === 'live'
      ? `${marketOpen ? 'Live market feed active' : 'Exchange regular session is currently closed'}${
          feedProvider ? ` (${feedProvider})` : ''
        }`
      : feedReason ?? feedBadgeLabel;

  return (
    <div
      data-testid="chart-legend"
      className="absolute top-3 left-3.5 z-20 flex flex-col gap-1.5 pointer-events-none select-none max-w-[calc(100%-96px)]"
    >
      {/* Row 1: Editorial Instrument Header + Spaced Tabular OHLC */}
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        {showSymbolTitle && (
          <div className="flex items-baseline gap-2">
            <span className={`text-[13.5px] font-semibold tracking-[-0.005em] ${primaryTextClass}`}>
              {symbolTitleMode === 'ticker' ? symbol : symbolInfo?.name ?? symbol}
            </span>
            <span className={`text-[11.5px] font-medium ${mutedTextClass}`}>
              {symbolTitleMode !== 'ticker' && symbolInfo?.name && symbolInfo.name !== symbol
                ? `${symbol} · `
                : ''}
              {timeframe} · {symbolInfo?.exchange ?? 'MARKET'}
            </span>
          </div>
        )}

        {/* Truthful Feed Status, Stale Timestamp & Candle Countdown */}
        {(showOpenMarketStatus || feedStatus !== 'live') && (
          <span
            data-testid="chart-feed-badge"
            title={feedBadgeTitle}
            className={`inline-flex items-center gap-1.5 text-[11px] font-mono tabular-nums ${
              feedStatus !== 'live'
                ? 'px-1.5 py-[1px] rounded-[5px] border border-[var(--tv-border)] bg-[var(--tv-bg-panel)]/85'
                : mutedTextClass
            }`}
          >
            <span className={`w-[6px] h-[6px] rounded-full shrink-0 ${feedBadgeDotClass}`} />
            <span className={feedBadgeTextClass}>{feedBadgeLabel}</span>
            {countdownLabel && (
              <span className={`${mutedTextClass} opacity-80`}>· {countdownLabel}</span>
            )}
          </span>
        )}

        {/* Spaced Monospace OHLC Readout */}
        {displayBar && (showOhlcValues || showBarChangeValues) && (
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-[11.5px] font-mono tabular-nums">
            {showOhlcValues && (
              <>
                <span>
                  <span className={`${mutedTextClass} mr-[5px]`}>O</span>
                  <span className={barColorClass}>
                    {formatNum(displayBar.open, displayBar.close, symbol, precisionOverride)}
                  </span>
                </span>
                <span>
                  <span className={`${mutedTextClass} mr-[5px]`}>H</span>
                  <span className={barColorClass}>
                    {formatNum(displayBar.high, displayBar.close, symbol, precisionOverride)}
                  </span>
                </span>
                <span>
                  <span className={`${mutedTextClass} mr-[5px]`}>L</span>
                  <span className={barColorClass}>
                    {formatNum(displayBar.low, displayBar.close, symbol, precisionOverride)}
                  </span>
                </span>
                <span>
                  <span className={`${mutedTextClass} mr-[5px]`}>C</span>
                  <span className={barColorClass}>
                    {formatNum(displayBar.close, displayBar.close, symbol, precisionOverride)}
                  </span>
                </span>
              </>
            )}
            {showBarChangeValues && (
              <span className={delta >= 0 ? bullClass : bearClass}>
                {delta >= 0 ? '+' : ''}
                {formatNum(delta, displayBar.close, symbol, precisionOverride)} (
                {delta >= 0 ? '+' : ''}
                {deltaPct.toFixed(2)}%)
              </span>
            )}
            {showVolumeLegend && (
              <span>
                <span className={`${mutedTextClass} mr-[5px]`}>Vol</span>
                <span className={secondaryTextClass}>{formatVol(displayBar.volume)}</span>
              </span>
            )}
          </div>
        )}
      </div>

      {/* Row 2: Institutional Glass Dealing Ticket & Quiet Overlay Strip */}
      {showBidAskPill && displayBar && feedStatus !== 'unavailable' && (
        <div
          style={{ pointerEvents: 'auto' }}
          className="flex flex-wrap items-center gap-2 mt-0.5"
        >
          {/* Translucent Glass Sell / Spread / Buy Dealing Ticket */}
          <div className="inline-flex items-center rounded-[7px] border border-[var(--tv-border-strong)] bg-[var(--tv-glass)] backdrop-blur-md overflow-hidden text-[11.5px] font-mono tabular-nums shadow-[0_4px_20px_rgba(0,0,0,0.22)]">
            <button
              type="button"
              data-testid="legend-sell-btn"
              title={`1-Click Paper Market Sell ${symbol} @ ${formatNum(sellPx, displayBar.close, symbol, precisionOverride)}`}
              onClick={() => {
                void apiClient
                  .placePaperOrder({
                    symbol,
                    side: 'short',
                    notionalUsd: 2500,
                    price: sellPx,
                    stopLossPct: 2,
                    takeProfitPct: 5,
                    note: '1-Click Chart Legend SELL',
                  })
                  .then((res) => {
                    if (res.ok) {
                      setPaperAccount(res.state);
                      setOrderToast(
                        `SHORT ${symbol} @ ${formatNum(sellPx, displayBar.close, symbol, precisionOverride)}`,
                      );
                      window.setTimeout(() => setOrderToast(null), 2200);
                    }
                  })
                  .catch((err) => {
                    setOrderToast(err instanceof Error ? err.message : 'Order blocked');
                    window.setTimeout(() => setOrderToast(null), 2200);
                  });
              }}
              className="px-2.5 py-[5px] flex items-center gap-1.5 text-[var(--tv-bear)] hover:bg-[var(--tv-bear)]/12 transition-colors cursor-pointer"
            >
              <span className="font-semibold">
                {formatNum(sellPx, displayBar.close, symbol, precisionOverride)}
              </span>
              <span className="font-sans text-[9.5px] font-semibold tracking-wider">
                SELL
              </span>
            </button>

            <span className="px-2 py-[5px] text-[10px] text-[var(--tv-text-muted)] border-x border-[var(--tv-border)]">
              {displayBar.close < 10 ? spread.toFixed(4) : spread.toFixed(2)}
            </span>

            <button
              type="button"
              data-testid="legend-buy-btn"
              title={`1-Click Paper Market Buy ${symbol} @ ${formatNum(buyPx, displayBar.close, symbol, precisionOverride)}`}
              onClick={() => {
                void apiClient
                  .placePaperOrder({
                    symbol,
                    side: 'long',
                    notionalUsd: 2500,
                    price: buyPx,
                    stopLossPct: 2,
                    takeProfitPct: 5,
                    note: '1-Click Chart Legend BUY',
                  })
                  .then((res) => {
                    if (res.ok) {
                      setPaperAccount(res.state);
                      setOrderToast(
                        `LONG ${symbol} @ ${formatNum(buyPx, displayBar.close, symbol, precisionOverride)}`,
                      );
                      window.setTimeout(() => setOrderToast(null), 2200);
                    }
                  })
                  .catch((err) => {
                    setOrderToast(err instanceof Error ? err.message : 'Order blocked');
                    window.setTimeout(() => setOrderToast(null), 2200);
                  });
              }}
              className="px-2.5 py-[5px] flex items-center gap-1.5 text-[var(--tv-bull)] hover:bg-[var(--tv-bull)]/12 transition-colors cursor-pointer"
            >
              <span className="font-semibold">
                {formatNum(buyPx, displayBar.close, symbol, precisionOverride)}
              </span>
              <span className="font-sans text-[9.5px] font-semibold tracking-wider">
                BUY
              </span>
            </button>
          </div>

          {/* Quiet Glass Analytical Overlay Toggles */}
          <div className="inline-flex items-center rounded-[7px] border border-[var(--tv-border)] bg-[var(--tv-glass)] backdrop-blur-md p-[2px] gap-0.5">
            <button
              type="button"
              data-testid="legend-toggle-vp"
              onClick={toggleVolumeProfile}
              title="Visible-Range Volume Profile (POC / VAH / VAL)"
              className={`px-2 py-[3px] rounded-[5px] text-[10.5px] font-medium transition-colors cursor-pointer ${
                showVolumeProfile
                  ? 'bg-[var(--tv-bg-active)] text-[var(--tv-text-primary)] font-semibold'
                  : 'text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)] hover:bg-[var(--tv-bg-hover)]'
              }`}
            >
              VPVR
            </button>
            <button
              type="button"
              data-testid="legend-toggle-smc"
              onClick={toggleSmcOverlay}
              title="Smart Money Concepts (BOS / CHoCH / FVG / Order Blocks)"
              className={`px-2 py-[3px] rounded-[5px] text-[10.5px] font-medium transition-colors cursor-pointer ${
                showSmcOverlay
                  ? 'bg-[var(--tv-bg-active)] text-[var(--tv-text-primary)] font-semibold'
                  : 'text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)] hover:bg-[var(--tv-bg-hover)]'
              }`}
            >
              SMC
            </button>
            <button
              type="button"
              data-testid="legend-toggle-sessions"
              onClick={toggleSessionsOverlay}
              title="Session Killzones (Asia / London / NY) & Liquidity Draws"
              className={`px-2 py-[3px] rounded-[5px] text-[10.5px] font-medium transition-colors cursor-pointer ${
                showSessionsOverlay
                  ? 'bg-[var(--tv-bg-active)] text-[var(--tv-text-primary)] font-semibold'
                  : 'text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)] hover:bg-[var(--tv-bg-hover)]'
              }`}
            >
              Sessions
            </button>
          </div>

          {orderToast && (
            <span className="px-2.5 py-1 rounded-[6px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-bull)]/40 text-[var(--tv-bull)] text-[11px] font-mono font-medium shadow-sm">
              {orderToast}
            </span>
          )}
        </div>
      )}

      {/* Indicator Collapse Toggle when Indicators/Compare exist */}
      {(indicators.length > 0 || compareSymbols.length > 0) && (
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            style={{ pointerEvents: 'auto' }}
            aria-label={collapsed ? 'Expand indicator legend' : 'Collapse indicator legend'}
            onClick={() => setCollapsed((c) => !c)}
            className="h-5 px-1.5 rounded-[4px] bg-[var(--tv-bg-panel)]/80 border border-[var(--tv-border)] inline-flex items-center gap-1 text-[10.5px] text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)] cursor-pointer"
          >
            <span>
              {indicators.length + compareSymbols.length} stud
              {indicators.length + compareSymbols.length === 1 ? 'y' : 'ies'}
            </span>
            {collapsed ? (
              <ChevronDown className="w-3 h-3" />
            ) : (
              <ChevronUp className="w-3 h-3" />
            )}
          </button>
        </div>
      )}

      {/* Compare Symbols Chips */}
      {!collapsed && compareSymbols.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          {compareSymbols.map((sym) => (
            <div
              key={sym}
              style={{ pointerEvents: 'auto' }}
              className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[5px] bg-[var(--tv-bg-panel)]/90 border border-[var(--tv-border)] text-[var(--tv-text-primary)]"
            >
              <span className="w-2 h-2 rounded-full bg-[var(--tv-warn)]" />
              <span>Compare: {sym}</span>
              <button
                type="button"
                aria-label={`Remove compare ${sym}`}
                onClick={() => removeCompareSymbol(sym)}
                className="text-[var(--tv-text-muted)] hover:text-[var(--tv-bear)] cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Active Technical Indicators */}
      {!collapsed && indicators.length > 0 && (
        <div className="flex flex-col items-start gap-1">
          {indicators.map((ind) => {
            const values = formatIndicatorValuesForTime(ind, bars, displayBar?.time);
            const paramList = Object.values(ind.params).join(', ');
            return (
              <div key={ind.instanceId} className="relative flex flex-col items-start">
                <div
                  data-testid={`legend-indicator-${ind.instanceId}`}
                  style={{ pointerEvents: 'auto' }}
                  className={`group/ind inline-flex items-center gap-1.5 px-1.5 py-0.5 rounded-[5px] bg-[var(--tv-bg-canvas)]/75 hover:bg-[var(--tv-bg-elevated)]/95 border border-transparent hover:border-[var(--tv-border)] text-[11px] transition-colors ${
                    !ind.visible ? 'opacity-50' : ''
                  }`}
                >
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    style={{ backgroundColor: ind.color }}
                  />
                  {(showIndicatorTitles || (showIndicatorArguments && paramList)) && (
                    <span className={`font-medium ${primaryTextClass}`}>
                      {showIndicatorTitles ? ind.name : ''}
                      {showIndicatorArguments && paramList
                        ? `${showIndicatorTitles ? ' ' : ''}(${paramList})`
                        : ''}
                    </span>
                  )}
                  {showIndicatorValues && values.length > 0 && (
                    <span
                      className="font-mono tabular-nums font-medium"
                      style={{ color: `color-mix(in srgb, ${ind.color} 50%, var(--tv-text-primary))` }}
                    >
                      {values.join(' ')}
                    </span>
                  )}

                  <div className="flex items-center gap-0.5 ml-1">
                    <button
                      type="button"
                      data-testid={`legend-indicator-toggle-${ind.instanceId}`}
                      aria-label={ind.visible ? `Hide ${ind.name}` : `Show ${ind.name}`}
                      title={ind.visible ? 'Hide' : 'Show'}
                      onClick={() => toggleIndicatorVisibility(ind.instanceId)}
                      className="w-5 h-5 rounded flex items-center justify-center text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)] hover:bg-[var(--tv-bg-hover)] cursor-pointer"
                    >
                      {ind.visible ? (
                        <Eye className="w-3 h-3" />
                      ) : (
                        <EyeOff className="w-3 h-3" />
                      )}
                    </button>

                    <button
                      type="button"
                      data-testid={`legend-indicator-settings-${ind.instanceId}`}
                      aria-label={`Settings for ${ind.name}`}
                      title="Settings"
                      onClick={() => openParamsEditor(ind)}
                      className="w-5 h-5 rounded flex items-center justify-center text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)] hover:bg-[var(--tv-bg-hover)] cursor-pointer"
                    >
                      <Settings className="w-3 h-3" />
                    </button>

                    <button
                      type="button"
                      data-testid={`legend-indicator-remove-${ind.instanceId}`}
                      aria-label={`Remove ${ind.name}`}
                      title="Remove"
                      onClick={() => removeIndicator(ind.instanceId)}
                      className="w-5 h-5 rounded flex items-center justify-center text-[var(--tv-text-muted)] hover:text-[var(--tv-bear)] hover:bg-[var(--tv-bg-hover)] cursor-pointer"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                </div>

                {editingIndId === ind.instanceId && (
                  <div
                    style={{ pointerEvents: 'auto' }}
                    className="mt-1 z-30 p-2 rounded-[8px] border border-[var(--tv-border-strong)] bg-[var(--tv-bg-elevated)] shadow-xl flex items-center gap-2 text-[11px]"
                  >
                    {Object.entries(draftParams).length === 0 ? (
                      <span className="text-[var(--tv-text-muted)]">No editable inputs</span>
                    ) : (
                      Object.entries(draftParams).map(([key, val]) => (
                        <label key={key} className="flex items-center gap-1">
                          <span className="text-[var(--tv-text-muted)] capitalize">
                            {key}:
                          </span>
                          <input
                            type="number"
                            min={1}
                            value={val}
                            onChange={(e) =>
                              setDraftParams((prev) => ({
                                ...prev,
                                [key]: e.target.value,
                              }))
                            }
                            className="w-14 h-6 px-1.5 rounded bg-[var(--tv-bg-panel)] border border-[var(--tv-border)] text-[var(--tv-text-primary)] font-mono tabular-nums"
                          />
                        </label>
                      ))
                    )}
                    <button
                      type="button"
                      onClick={() => applyParamsEdit(ind.instanceId)}
                      className="h-6 px-2.5 rounded bg-[var(--tv-accent)] hover:bg-[var(--tv-accent-hover)] text-[var(--tv-on-accent)] font-medium cursor-pointer"
                    >
                      Apply
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
