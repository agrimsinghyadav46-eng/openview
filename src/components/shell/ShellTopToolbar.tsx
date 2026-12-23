import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  Bell,
  Camera,
  CandlestickChart,
  ChevronDown,
  Clock,
  LayoutGrid,
  Maximize2,
  Moon,
  MoreHorizontal,
  Plug,
  Plus,
  Redo2,
  Search,
  Settings,
  Sparkles,
  Sun,
  Undo2,
} from 'lucide-react';
import type { ChartStyle, Timeframe } from '../../../shared/types';
import { useWorkspaceStore } from '../../state/workspaceStore';
import { FeedStatusPill } from './FeedStatusPill';
import type { WorkspaceSlots } from './slots';

const PINNED_TIMEFRAMES: readonly Timeframe[] = ['1m', '5m', '15m', '1h', '4h', '1D'];

const TIMEFRAME_GROUPS: ReadonlyArray<{
  label: string;
  items: ReadonlyArray<{ tf: Timeframe; title: string }>;
}> = [
  {
    label: 'Intraday',
    items: [
      { tf: '1m', title: '1 minute' },
      { tf: '5m', title: '5 minutes' },
      { tf: '15m', title: '15 minutes' },
      { tf: '1h', title: '1 hour' },
      { tf: '4h', title: '4 hours' },
    ],
  },
  {
    label: 'Higher Timeframe',
    items: [
      { tf: '1D', title: '1 day' },
      { tf: '1W', title: '1 week' },
      { tf: '1M', title: '1 month' },
    ],
  },
];

const CHART_STYLE_OPTIONS: ReadonlyArray<{ id: ChartStyle; label: string }> = [
  { id: 'candles', label: 'Candles' },
  { id: 'hollow_candles', label: 'Hollow Candles' },
  { id: 'bars', label: 'OHLC Bars' },
  { id: 'line', label: 'Line' },
  { id: 'area', label: 'Area' },
];

interface ShellTopToolbarProps {
  slots?: WorkspaceSlots;
}

export function ShellTopToolbar({ slots }: ShellTopToolbarProps) {
  const symbol = useWorkspaceStore((s) => s.symbol);
  const symbolInfo = useWorkspaceStore((s) => s.symbolInfo);
  const timeframe = useWorkspaceStore((s) => s.timeframe);
  const chartStyle = useWorkspaceStore((s) => s.chartStyle);
  const theme = useWorkspaceStore((s) => s.theme);
  const replayActive = useWorkspaceStore((s) => s.replayActive);
  const mainMenuOpen = useWorkspaceStore((s) => s.mainMenuOpen);
  const undoCount = useWorkspaceStore((s) => s.undoStack.length);
  const redoCount = useWorkspaceStore((s) => s.redoStack.length);
  const activeWorkspaceView = useWorkspaceStore((s) => s.activeWorkspaceView);
  const bottomDrawerOpen = useWorkspaceStore((s) => s.bottomDrawerOpen);
  const activeBottomTab = useWorkspaceStore((s) => s.activeBottomTab);
  const forwardTestActive = useWorkspaceStore((s) => s.forwardTestActive);

  const setTimeframe = useWorkspaceStore((s) => s.setTimeframe);
  const setChartStyle = useWorkspaceStore((s) => s.setChartStyle);
  const toggleTheme = useWorkspaceStore((s) => s.toggleTheme);
  const setSymbolSearchOpen = useWorkspaceStore((s) => s.setSymbolSearchOpen);
  const setIndicatorsModalOpen = useWorkspaceStore((s) => s.setIndicatorsModalOpen);
  const setChartSettingsOpen = useWorkspaceStore((s) => s.setChartSettingsOpen);
  const startReplay = useWorkspaceStore((s) => s.startReplay);
  const stopReplay = useWorkspaceStore((s) => s.stopReplay);
  const setMainMenuOpen = useWorkspaceStore((s) => s.setMainMenuOpen);
  const toggleRightTab = useWorkspaceStore((s) => s.toggleRightTab);
  const openConnectionsModal = useWorkspaceStore((s) => s.openConnectionsModal);
  const setActiveBottomTab = useWorkspaceStore((s) => s.setActiveBottomTab);
  const toggleHeatmapView = useWorkspaceStore((s) => s.toggleHeatmapView);
  const setActiveWorkspaceView = useWorkspaceStore((s) => s.setActiveWorkspaceView);
  const undo = useWorkspaceStore((s) => s.undo);
  const redo = useWorkspaceStore((s) => s.redo);

  const [tfMenuOpen, setTfMenuOpen] = useState(false);
  const [styleMenuOpen, setStyleMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const rootRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) {
        setTfMenuOpen(false);
        setStyleMenuOpen(false);
        setMoreMenuOpen(false);
        setMainMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        // Already open (or key held down): keep the current query and compare mode.
        if (e.repeat || useWorkspaceStore.getState().symbolSearchOpen) return;
        setSymbolSearchOpen(true);
      }
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [setMainMenuOpen, setSymbolSearchOpen]);

  const handleFullscreen = () => {
    if (!document.fullscreenElement) {
      void document.documentElement.requestFullscreen?.().catch(() => {});
    } else {
      void document.exitFullscreen?.().catch(() => {});
    }
  };

  const handleSnapshot = () => {
    const canvases = document.querySelectorAll<HTMLCanvasElement>(
      '[data-testid="chart-canvas-pane"] canvas',
    );
    if (canvases.length === 0) return;
    const base = canvases[0];
    const out = document.createElement('canvas');
    out.width = base.width || 1200;
    out.height = base.height || 680;
    const ctx = out.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = theme === 'dark' ? '#09090b' : '#ffffff';
    ctx.fillRect(0, 0, out.width, out.height);
    canvases.forEach((c) => {
      try {
        ctx.drawImage(c, 0, 0, out.width, out.height);
      } catch {
        // ignore cross-origin or empty canvas
      }
    });
    const link = document.createElement('a');
    link.download = `tv-ultra-${symbol}-${timeframe}.png`;
    link.href = out.toDataURL('image/png');
    link.click();
  };

  const isHigherTfSelected = timeframe === '1W' || timeframe === '1M';
  const isBacktesterActive = bottomDrawerOpen && activeBottomTab === 'backtester';
  const isForwardActive =
    bottomDrawerOpen &&
    (activeBottomTab === 'forward_test' || activeBottomTab === 'autotrade');

  return (
    <header
      ref={rootRef}
      className="h-[48px] shrink-0 flex items-center bg-[var(--tv-bg-panel)] border-b border-[var(--tv-border)] select-none"
    >
      {/* Top-Left Geometric Brand Emblem & Menu (46px aligned with left rail) */}
      <div className="relative w-[46px] h-full shrink-0 border-r border-[var(--tv-border)] flex items-center justify-center">
        <button
          type="button"
          onClick={() => {
            setMainMenuOpen(!mainMenuOpen);
            setTfMenuOpen(false);
            setStyleMenuOpen(false);
            setMoreMenuOpen(false);
          }}
          aria-label="Main menu"
          title="Workspace Menu"
          className="w-[30px] h-[30px] rounded-[7px] flex items-center justify-center text-[var(--tv-text-primary)] hover:bg-[var(--tv-bg-hover)] transition-colors cursor-pointer"
        >
          <svg
            width="17"
            height="17"
            viewBox="0 0 20 20"
            fill="none"
            aria-hidden="true"
            className="shrink-0"
          >
            <rect x="2.5" y="10.5" width="3.2" height="7" rx="1" fill="currentColor" opacity="0.48" />
            <rect x="8.4" y="5.5" width="3.2" height="12" rx="1" fill="currentColor" opacity="0.82" />
            <rect x="14.3" y="2.5" width="3.2" height="15" rx="1" fill="currentColor" />
          </svg>
        </button>

        {mainMenuOpen && (
          <div className="absolute top-[46px] left-2 z-50 w-[236px] rounded-[10px] border border-[var(--tv-border-strong)] bg-[var(--tv-bg-elevated)] shadow-[0_18px_48px_rgba(0,0,0,0.45)] py-1.5 text-[12.5px]">
            <div className="px-3 py-1.5 text-[11px] font-semibold text-[var(--tv-text-muted)]">
              TV Ultra Workspace
            </div>
            <button
              type="button"
              onClick={() => {
                toggleTheme();
                setMainMenuOpen(false);
              }}
              className="w-full px-3 py-2 flex items-center justify-between hover:bg-[var(--tv-bg-hover)] text-[var(--tv-text-primary)] cursor-pointer transition-colors"
            >
              <span>Appearance</span>
              <span className="text-[11px] text-[var(--tv-text-muted)] capitalize">
                {theme}
              </span>
            </button>
            <button
              type="button"
              onClick={() => {
                openConnectionsModal('gemini');
                setMainMenuOpen(false);
              }}
              className="w-full px-3 py-2 flex items-center justify-between hover:bg-[var(--tv-bg-hover)] text-[var(--tv-text-primary)] cursor-pointer transition-colors"
            >
              <span>AI Providers &amp; OpenCode</span>
              <Plug className="w-3.5 h-3.5 text-[var(--tv-text-muted)]" />
            </button>
            <button
              type="button"
              onClick={() => {
                setChartSettingsOpen(true);
                setMainMenuOpen(false);
              }}
              className="w-full px-3 py-2 flex items-center justify-between hover:bg-[var(--tv-bg-hover)] text-[var(--tv-text-primary)] cursor-pointer transition-colors"
            >
              <span>Chart Settings</span>
              <Settings className="w-3.5 h-3.5 text-[var(--tv-text-muted)]" />
            </button>
            <button
              type="button"
              onClick={() => {
                toggleHeatmapView();
                setMainMenuOpen(false);
              }}
              className="w-full px-3 py-2 flex items-center justify-between hover:bg-[var(--tv-bg-hover)] text-[var(--tv-text-primary)] cursor-pointer transition-colors"
            >
              <span>Market Heatmap</span>
              <LayoutGrid className="w-3.5 h-3.5 text-[var(--tv-text-muted)]" />
            </button>
            <button
              type="button"
              onClick={() => {
                toggleRightTab('alerts');
                setMainMenuOpen(false);
              }}
              className="w-full px-3 py-2 flex items-center justify-between hover:bg-[var(--tv-bg-hover)] text-[var(--tv-text-primary)] cursor-pointer transition-colors"
            >
              <span>Price Alerts</span>
              <Bell className="w-3.5 h-3.5 text-[var(--tv-text-muted)]" />
            </button>
            <div className="my-1 tv-divider-h" />
            <div className="px-3 py-1.5 text-[11px] text-[var(--tv-text-muted)] flex items-center justify-between">
              <span>Symbol Search</span>
              <kbd className="px-1.5 py-0.5 rounded bg-[var(--tv-bg-hover)] font-mono text-[10px] text-[var(--tv-text-secondary)]">
                ⌘K
              </kbd>
            </div>
          </div>
        )}
      </div>

      {/* Main Serene Command Bar */}
      <div
        data-testid="top-toolbar"
        className="flex-1 min-w-0 h-full flex items-center px-3 gap-2"
      >
        {/* Zone 1: Instrument Search + Intervals + Chart Tools */}
        <div className="flex items-center gap-1.5 min-w-0">
          <button
            type="button"
            data-testid="symbol-search-trigger"
            aria-label="Symbol search"
            onClick={() => setSymbolSearchOpen(true)}
            className="h-[30px] max-w-[220px] px-2.5 rounded-[7px] flex items-center gap-2 bg-[var(--tv-bg-elevated)]/70 hover:bg-[var(--tv-bg-hover)] border border-[var(--tv-border)] text-[var(--tv-text-primary)] transition-colors shrink-0 cursor-pointer"
          >
            <Search className="w-3.5 h-3.5 text-[var(--tv-text-muted)]" strokeWidth={1.7} />
            <span className="min-w-0 truncate text-[13px] font-bold tracking-[-0.015em]" title={symbol}>{symbol}</span>
            {symbolInfo?.exchange && (
              <span className="hidden sm:inline shrink-0 text-[11px] text-[var(--tv-text-muted)] font-medium">
                {symbolInfo.exchange}
              </span>
            )}
            <kbd className="hidden 2xl:inline-flex items-center px-1 py-0.5 rounded bg-[var(--tv-bg-panel)] border border-[var(--tv-border)] font-mono text-[9.5px] text-[var(--tv-text-muted)] leading-none">
              ⌘K
            </kbd>
          </button>

          <div className="tv-divider-v mx-0.5" />

          {/* Interval Selector */}
          <div className="relative flex items-center gap-0.5 shrink-0">
            {PINNED_TIMEFRAMES.map((tf) => {
              const active = timeframe === tf;
              return (
                <button
                  key={tf}
                  type="button"
                  data-testid={`timeframe-btn-${tf}`}
                  aria-label={`Timeframe ${tf}`}
                  aria-pressed={active}
                  onClick={() => {
                    void setTimeframe(tf);
                  }}
                  className={`h-[28px] px-2 rounded-[6px] text-[12px] tabular-nums transition-colors cursor-pointer ${
                    active
                      ? 'bg-[var(--tv-bg-active)] text-[var(--tv-text-primary)] font-semibold'
                      : 'text-[var(--tv-text-muted)] hover:bg-[var(--tv-bg-hover)] hover:text-[var(--tv-text-primary)] font-medium'
                  }`}
                >
                  {tf}
                </button>
              );
            })}

            <button
              type="button"
              data-testid="timeframe-dropdown-trigger"
              aria-label="More intervals"
              aria-expanded={tfMenuOpen}
              onClick={() => {
                setTfMenuOpen((v) => !v);
                setStyleMenuOpen(false);
                setMoreMenuOpen(false);
              }}
              className={`h-[28px] px-1.5 rounded-[6px] flex items-center gap-0.5 text-[12px] transition-colors cursor-pointer ${
                isHigherTfSelected
                  ? 'bg-[var(--tv-bg-active)] text-[var(--tv-text-primary)] font-semibold'
                  : 'text-[var(--tv-text-muted)] hover:bg-[var(--tv-bg-hover)] hover:text-[var(--tv-text-primary)]'
              }`}
            >
              {isHigherTfSelected && <span>{timeframe}</span>}
              <ChevronDown className="w-3.5 h-3.5" />
            </button>

            {tfMenuOpen && (
              <div className="absolute top-[38px] left-0 z-50 w-[212px] rounded-[10px] border border-[var(--tv-border-strong)] bg-[var(--tv-bg-elevated)] shadow-[0_18px_48px_rgba(0,0,0,0.45)] py-1.5">
                {TIMEFRAME_GROUPS.map((group) => (
                  <div key={group.label} className="mb-1 last:mb-0">
                    <div className="px-3 py-1 text-[10.5px] font-medium text-[var(--tv-text-muted)]">
                      {group.label}
                    </div>
                    {group.items.map((item) => {
                      const active = timeframe === item.tf;
                      return (
                        <button
                          key={item.tf}
                          type="button"
                          data-testid={`timeframe-menu-${item.tf}`}
                          onClick={() => {
                            void setTimeframe(item.tf);
                            setTfMenuOpen(false);
                          }}
                          className={`w-full px-3 py-1.5 flex items-center justify-between text-[12px] hover:bg-[var(--tv-bg-hover)] cursor-pointer transition-colors ${
                            active
                              ? 'text-[var(--tv-text-primary)] font-semibold bg-[var(--tv-bg-hover)]/60'
                              : 'text-[var(--tv-text-secondary)]'
                          }`}
                        >
                          <span className="flex items-center gap-2">
                            <Clock className="w-3.5 h-3.5 text-[var(--tv-text-muted)]" />
                            {item.title}
                          </span>
                          <span className="text-[11px] font-mono text-[var(--tv-text-muted)]">
                            {item.tf}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="tv-divider-v mx-0.5" />

          {/* Chart Style */}
          <div className="relative shrink-0">
            <button
              type="button"
              data-testid="chart-style-trigger"
              aria-label="Chart style"
              aria-expanded={styleMenuOpen}
              title={`Chart style: ${chartStyle}`}
              onClick={() => {
                setStyleMenuOpen((v) => !v);
                setTfMenuOpen(false);
                setMoreMenuOpen(false);
              }}
              className="h-[28px] px-2 rounded-[6px] flex items-center gap-1 text-[var(--tv-text-secondary)] hover:bg-[var(--tv-bg-hover)] hover:text-[var(--tv-text-primary)] transition-colors cursor-pointer"
            >
              <CandlestickChart className="w-4 h-4" strokeWidth={1.55} />
              <ChevronDown className="w-3 h-3 text-[var(--tv-text-muted)]" />
            </button>

            {styleMenuOpen && (
              <div className="absolute top-[38px] left-0 z-50 w-[184px] rounded-[10px] border border-[var(--tv-border-strong)] bg-[var(--tv-bg-elevated)] shadow-[0_18px_48px_rgba(0,0,0,0.45)] py-1.5">
                {CHART_STYLE_OPTIONS.map((opt) => {
                  const active = chartStyle === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      data-testid={`chart-style-option-${opt.id}`}
                      onClick={() => {
                        setChartStyle(opt.id);
                        setStyleMenuOpen(false);
                      }}
                      className={`w-full px-3 py-1.5 flex items-center justify-between text-[12px] hover:bg-[var(--tv-bg-hover)] cursor-pointer transition-colors ${
                        active
                          ? 'text-[var(--tv-text-primary)] font-semibold bg-[var(--tv-bg-hover)]/60'
                          : 'text-[var(--tv-text-secondary)]'
                      }`}
                    >
                      <span>{opt.label}</span>
                      {active && (
                        <span className="w-1.5 h-1.5 rounded-full bg-[var(--tv-text-primary)]" />
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Indicators */}
          <button
            type="button"
            data-testid="indicators-trigger"
            aria-label="Indicators"
            onClick={() => setIndicatorsModalOpen(true)}
            className="h-[28px] px-2.5 rounded-[6px] flex items-center gap-1.5 text-[var(--tv-text-secondary)] hover:bg-[var(--tv-bg-hover)] hover:text-[var(--tv-text-primary)] transition-colors shrink-0 cursor-pointer whitespace-nowrap"
          >
            <Activity className="w-3.5 h-3.5" strokeWidth={1.6} />
            <span className="text-[12px] font-medium">Indicators</span>
          </button>
        </div>

        {/* Zone 2: Unified Segmented Workstation Mode Rail */}
        <div className="hidden lg:flex items-center p-[2px] ml-2 rounded-[7px] bg-[var(--tv-bg-canvas)]/75 border border-[var(--tv-border)] shrink-0">
          <button
            type="button"
            data-testid="topbar-heatmap-btn"
            aria-label="Market Heatmap"
            aria-pressed={activeWorkspaceView === 'heatmap'}
            title="Real-Time Market Heatmap & Volatility Clusters"
            onClick={toggleHeatmapView}
            className={`h-[24px] px-2.5 rounded-[5px] text-[11.5px] font-medium whitespace-nowrap transition-colors cursor-pointer ${
              activeWorkspaceView === 'heatmap'
                ? 'bg-[var(--tv-bg-active)] text-[var(--tv-text-primary)] font-semibold'
                : 'text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)]'
            }`}
          >
            Heatmap
          </button>

          <button
            type="button"
            data-testid="topbar-replay-btn"
            aria-label="Bar Replay"
            aria-pressed={replayActive}
            title="Bar Replay"
            onClick={() => {
              if (activeWorkspaceView === 'heatmap') setActiveWorkspaceView('chart');
              if (replayActive) stopReplay();
              else startReplay();
            }}
            className={`h-[24px] px-2.5 rounded-[5px] text-[11.5px] font-medium whitespace-nowrap transition-colors cursor-pointer ${
              replayActive
                ? 'bg-[var(--tv-bg-active)] text-[var(--tv-text-primary)] font-semibold'
                : 'text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)]'
            }`}
          >
            Replay
          </button>

          <button
            type="button"
            data-testid="topbar-strategy-btn"
            aria-label="Strategy Tester"
            title="Strategy Backtester"
            onClick={() => {
              if (activeWorkspaceView === 'heatmap') setActiveWorkspaceView('chart');
              setActiveBottomTab('backtester');
            }}
            className={`h-[24px] px-2.5 rounded-[5px] text-[11.5px] font-medium whitespace-nowrap transition-colors cursor-pointer ${
              isBacktesterActive
                ? 'bg-[var(--tv-bg-active)] text-[var(--tv-text-primary)] font-semibold'
                : 'text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)]'
            }`}
          >
            Backtester
          </button>

          <button
            type="button"
            data-testid="topbar-autotrade-btn"
            aria-label="Live Demo Forward Test"
            title="Paper Forward-Test Desk"
            onClick={() => {
              if (activeWorkspaceView === 'heatmap') setActiveWorkspaceView('chart');
              setActiveBottomTab('forward_test');
            }}
            className={`h-[24px] px-2.5 rounded-[5px] text-[11.5px] font-medium whitespace-nowrap transition-colors cursor-pointer flex items-center gap-1.5 ${
              forwardTestActive
                ? 'bg-[var(--tv-bull)]/14 text-[var(--tv-bull)] font-semibold'
                : isForwardActive
                  ? 'bg-[var(--tv-bg-active)] text-[var(--tv-text-primary)] font-semibold'
                  : 'text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)]'
            }`}
          >
            {forwardTestActive && (
              <span className="w-[5px] h-[5px] rounded-full bg-[var(--tv-bull)]" />
            )}
            <span>{forwardTestActive ? 'Paper Live' : 'Paper Desk'}</span>
          </button>
        </div>

        {/* Zone 3: Quiet Feed Status + Equity + Agent + Compact Utilities */}
        <div className="ml-auto flex items-center gap-2 shrink-0">
          <FeedStatusPill />

          {slots?.topBarPills ? (
            slots.topBarPills
          ) : (
            <button
              type="button"
              aria-label="Open AI Assistant"
              onClick={() => toggleRightTab('ai')}
              className="h-[30px] px-3 rounded-[6px] bg-[var(--tv-cta-bg)] hover:bg-[var(--tv-cta-hover)] text-[var(--tv-cta-text)] flex items-center gap-1.5 text-[12px] font-semibold transition-colors cursor-pointer"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span className="hidden lg:inline">Agent</span>
            </button>
          )}

          <div className="tv-divider-v" />

          {/* Clean 3-Icon Utility Cluster (Theme, Settings, More Tools) */}
          <div className="relative flex items-center gap-0.5 shrink-0">
            <button
              type="button"
              data-testid="theme-toggle-btn"
              aria-label="Toggle theme"
              title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
              onClick={toggleTheme}
              className="w-[28px] h-[28px] rounded-[6px] flex items-center justify-center text-[var(--tv-text-secondary)] hover:bg-[var(--tv-bg-hover)] hover:text-[var(--tv-text-primary)] transition-colors cursor-pointer"
            >
              {theme === 'dark' ? (
                <Sun className="w-[15px] h-[15px]" strokeWidth={1.6} />
              ) : (
                <Moon className="w-[15px] h-[15px]" strokeWidth={1.6} />
              )}
            </button>

            <button
              type="button"
              aria-label="Chart settings"
              title="Chart settings"
              onClick={() => setChartSettingsOpen(true)}
              className="hidden sm:flex w-[28px] h-[28px] rounded-[6px] items-center justify-center text-[var(--tv-text-secondary)] hover:bg-[var(--tv-bg-hover)] hover:text-[var(--tv-text-primary)] transition-colors cursor-pointer"
            >
              <Settings className="w-[15px] h-[15px]" strokeWidth={1.6} />
            </button>

            <button
              type="button"
              aria-label="More chart actions"
              aria-expanded={moreMenuOpen}
              title="Compare, Undo/Redo, Export, Fullscreen"
              onClick={() => {
                setMoreMenuOpen((v) => !v);
                setTfMenuOpen(false);
                setStyleMenuOpen(false);
              }}
              className="w-[28px] h-[28px] rounded-[6px] flex items-center justify-center text-[var(--tv-text-secondary)] hover:bg-[var(--tv-bg-hover)] hover:text-[var(--tv-text-primary)] transition-colors cursor-pointer"
            >
              <MoreHorizontal className="w-[15px] h-[15px]" strokeWidth={1.6} />
            </button>

            {moreMenuOpen && (
              <div className="absolute top-[38px] right-0 z-50 w-[208px] rounded-[10px] border border-[var(--tv-border-strong)] bg-[var(--tv-bg-elevated)] shadow-[0_18px_48px_rgba(0,0,0,0.45)] py-1.5 text-[12px]">
                <button
                  type="button"
                  onClick={() => {
                    setSymbolSearchOpen(true, true);
                    setMoreMenuOpen(false);
                  }}
                  className="w-full px-3 py-1.5 flex items-center justify-between hover:bg-[var(--tv-bg-hover)] text-[var(--tv-text-primary)] cursor-pointer transition-colors"
                >
                  <span className="flex items-center gap-2">
                    <Plus className="w-3.5 h-3.5 text-[var(--tv-text-muted)]" />
                    Compare Symbol
                  </span>
                </button>
                <div className="my-1 tv-divider-h" />
                <button
                  type="button"
                  data-testid="undo-btn"
                  disabled={undoCount === 0}
                  onClick={() => {
                    undo();
                    setMoreMenuOpen(false);
                  }}
                  className="w-full px-3 py-1.5 flex items-center justify-between hover:bg-[var(--tv-bg-hover)] text-[var(--tv-text-primary)] disabled:opacity-35 cursor-pointer transition-colors"
                >
                  <span className="flex items-center gap-2">
                    <Undo2 className="w-3.5 h-3.5 text-[var(--tv-text-muted)]" />
                    Undo Drawing
                  </span>
                  <span className="font-mono text-[10px] text-[var(--tv-text-muted)]">⌘Z</span>
                </button>
                <button
                  type="button"
                  data-testid="redo-btn"
                  disabled={redoCount === 0}
                  onClick={() => {
                    redo();
                    setMoreMenuOpen(false);
                  }}
                  className="w-full px-3 py-1.5 flex items-center justify-between hover:bg-[var(--tv-bg-hover)] text-[var(--tv-text-primary)] disabled:opacity-35 cursor-pointer transition-colors"
                >
                  <span className="flex items-center gap-2">
                    <Redo2 className="w-3.5 h-3.5 text-[var(--tv-text-muted)]" />
                    Redo Drawing
                  </span>
                  <span className="font-mono text-[10px] text-[var(--tv-text-muted)]">⌘Y</span>
                </button>
                <div className="my-1 tv-divider-h" />
                <button
                  type="button"
                  onClick={() => {
                    handleSnapshot();
                    setMoreMenuOpen(false);
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-[var(--tv-bg-hover)] text-[var(--tv-text-primary)] cursor-pointer transition-colors"
                >
                  <Camera className="w-3.5 h-3.5 text-[var(--tv-text-muted)]" />
                  Export Chart PNG
                </button>
                <button
                  type="button"
                  onClick={() => {
                    handleFullscreen();
                    setMoreMenuOpen(false);
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-[var(--tv-bg-hover)] text-[var(--tv-text-primary)] cursor-pointer transition-colors"
                >
                  <Maximize2 className="w-3.5 h-3.5 text-[var(--tv-text-muted)]" />
                  Toggle Fullscreen
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </header>
  );
}
