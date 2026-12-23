import { useMemo, useState } from 'react';
import { Plug } from 'lucide-react';
import type { HeatmapInstrument, ThemeMode } from '../../../shared/types';

interface VolatilityClusterPlotProps {
  instruments: HeatmapInstrument[];
  selectedSymbol: string | null;
  theme: ThemeMode;
  onSelect: (symbol: string) => void;
  onOpenChart: (symbol: string) => void;
  onConfigureFeeds?: () => void;
}

const VIEW_W = 860;
const VIEW_H = 490;
const PAD = { top: 34, right: 34, bottom: 44, left: 56 };
const PLOT_W = VIEW_W - PAD.left - PAD.right;
const PLOT_H = VIEW_H - PAD.top - PAD.bottom;

function isPlottableInstrument(item: HeatmapInstrument): boolean {
  return (
    item.feedStatus !== 'unavailable' &&
    item.hasLivePrice !== false &&
    Number.isFinite(item.price) &&
    item.price > 0
  );
}

export function VolatilityClusterPlot({
  instruments,
  selectedSymbol,
  theme,
  onSelect,
  onOpenChart,
  onConfigureFeeds,
}: VolatilityClusterPlotProps) {
  const [hovered, setHovered] = useState<HeatmapInstrument | null>(null);

  const plottedInstruments = useMemo(
    () => instruments.filter(isPlottableInstrument),
    [instruments],
  );
  const unconfiguredCount = instruments.length - plottedInstruments.length;

  const bounds = useMemo(() => {
    let maxRatio = 2.4;
    let maxAbsChg = 3.5;
    for (const item of plottedInstruments) {
      if (item.volatilityRatio > maxRatio) maxRatio = Math.min(4.0, item.volatilityRatio * 1.12);
      if (Math.abs(item.changePercent) > maxAbsChg) {
        maxAbsChg = Math.min(12, Math.abs(item.changePercent) * 1.15);
      }
    }
    return {
      minX: 0.2,
      maxX: Number(maxRatio.toFixed(2)),
      minY: -Number(maxAbsChg.toFixed(1)),
      maxY: Number(maxAbsChg.toFixed(1)),
    };
  }, [plottedInstruments]);

  const toX = (volRatio: number) => {
    const clamped = Math.max(bounds.minX, Math.min(bounds.maxX, volRatio));
    return PAD.left + ((clamped - bounds.minX) / (bounds.maxX - bounds.minX)) * PLOT_W;
  };

  const toY = (chgPct: number) => {
    const clamped = Math.max(bounds.minY, Math.min(bounds.maxY, chgPct));
    return PAD.top + ((bounds.maxY - clamped) / (bounds.maxY - bounds.minY)) * PLOT_H;
  };

  const zeroY = toY(0);
  const elevatedX = toX(1.25);
  const extremeX = toX(1.85);
  const compressedX = toX(0.65);

  const gridLineColor = theme === 'dark' ? 'rgba(255,255,255,0.06)' : 'rgba(9,9,11,0.07)';
  const axisLineColor = theme === 'dark' ? 'rgba(255,255,255,0.14)' : 'rgba(9,9,11,0.18)';
  const textMuted = '#71717a';
  const textSubtle = theme === 'dark' ? 'rgba(255,255,255,0.28)' : 'rgba(9,9,11,0.34)';

  const yTicks = [bounds.maxY, bounds.maxY / 2, 0, bounds.minY / 2, bounds.minY];
  const xTicks = [0.5, 1.0, 1.25, 1.85, Math.min(bounds.maxX, 2.4)].filter(
    (v, idx, arr) => v <= bounds.maxX + 0.05 && arr.indexOf(v) === idx,
  );

  return (
    <div
      data-testid="volatility-cluster-matrix"
      className="relative w-full h-full flex flex-col bg-[var(--tv-bg-canvas)] rounded-[8px] border border-[var(--tv-border)] overflow-hidden"
    >
      <div className="px-4 py-2.5 border-b border-[var(--tv-border)] flex flex-wrap items-center justify-between gap-3 shrink-0 bg-[var(--tv-bg-panel)]/50">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-[12.5px] font-semibold tracking-[-0.01em] text-[var(--tv-text-primary)]">
            Return vs. Volatility Cluster Matrix
          </span>
          <span className="text-[11px] text-[var(--tv-text-muted)] hidden xl:inline">
            · Normalized to rolling 30D realized vol
          </span>
        </div>
        <div className="flex items-center gap-3 text-[11px] text-[var(--tv-text-muted)] shrink-0">
          <span
            data-testid="volatility-matrix-feed-count"
            className="font-mono tabular-nums text-[10.5px] px-2 py-0.5 rounded-[5px] border border-[var(--tv-border)] bg-[var(--tv-bg-canvas)] text-[var(--tv-text-secondary)]"
          >
            {plottedInstruments.length} live plotted
            {unconfiguredCount > 0
              ? ` · ${unconfiguredCount} ${unconfiguredCount === 1 ? 'feed' : 'feeds'} unconfigured`
              : ''}
          </span>
          <span className="hidden sm:flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-full bg-[var(--tv-bull)]" />
            <span>Advancing</span>
          </span>
          <span className="hidden sm:flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-full bg-[var(--tv-bear)]" />
            <span>Declining</span>
          </span>
          <span className="hidden md:flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-full border border-[var(--tv-warn)]" />
            <span>Cluster Alert</span>
          </span>
        </div>
      </div>

      {plottedInstruments.length === 0 ? (
        <div className="flex-1 min-h-0 flex flex-col items-center justify-center p-6 text-center gap-3">
          <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[6px] border border-[var(--tv-border)] bg-[var(--tv-bg-panel)] text-[11px] text-[var(--tv-text-secondary)]">
            <span className="w-[6px] h-[6px] rounded-full bg-[var(--tv-bear)]" />
            <span>No Live Instruments Plotted</span>
          </div>
          <p className="max-w-[380px] text-[12px] text-[var(--tv-text-muted)] leading-relaxed">
            {unconfiguredCount > 0
              ? `${unconfiguredCount} filtered ${unconfiguredCount === 1 ? 'instrument has' : 'instruments have'} no configured market data feed and are excluded from volatility clustering.`
              : 'No instruments match the current filter.'}
          </p>
          {onConfigureFeeds && unconfiguredCount > 0 && (
            <button
              type="button"
              onClick={onConfigureFeeds}
              className="mt-1 h-[32px] px-3.5 rounded-[7px] bg-[var(--tv-cta-bg)] hover:bg-[var(--tv-cta-hover)] text-[var(--tv-cta-text)] text-[12px] font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <Plug className="w-3.5 h-3.5" />
              <span>Configure Feeds</span>
            </button>
          )}
        </div>
      ) : (
        <div className="relative flex-1 min-h-0 p-2">
          <svg
            viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
            className="w-full h-full select-none"
            role="img"
            aria-label="Volatility cluster scatter matrix comparing daily return against volatility expansion ratio"
          >
            {/* Subtle Volatility Regime Bands */}
            <rect
              x={PAD.left}
              y={PAD.top}
              width={Math.max(0, compressedX - PAD.left)}
              height={PLOT_H}
              fill={theme === 'dark' ? 'rgba(59,130,246,0.035)' : 'rgba(59,130,246,0.04)'}
            />
            <rect
              x={elevatedX}
              y={PAD.top}
              width={Math.max(0, extremeX - elevatedX)}
              height={PLOT_H}
              fill={theme === 'dark' ? 'rgba(245,158,11,0.045)' : 'rgba(245,158,11,0.055)'}
            />
            <rect
              x={extremeX}
              y={PAD.top}
              width={Math.max(0, PAD.left + PLOT_W - extremeX)}
              height={PLOT_H}
              fill={theme === 'dark' ? 'rgba(239,68,102,0.06)' : 'rgba(239,68,102,0.065)'}
            />

            {/* Horizontal Grid & Y Axis Ticks */}
            {yTicks.map((val, i) => {
              const y = toY(val);
              const isZero = Math.abs(val) < 0.01;
              return (
                <g key={`y-${i}`}>
                  <line
                    x1={PAD.left}
                    x2={PAD.left + PLOT_W}
                    y1={y}
                    y2={y}
                    stroke={isZero ? axisLineColor : gridLineColor}
                    strokeDasharray={isZero ? '4 4' : undefined}
                  />
                  <text
                    x={PAD.left - 10}
                    y={y + 3.5}
                    textAnchor="end"
                    fill={textMuted}
                    fontSize="10"
                    fontFamily="JetBrains Mono, ui-monospace, monospace"
                  >
                    {val > 0 ? `+${val.toFixed(1)}%` : `${val.toFixed(1)}%`}
                  </text>
                </g>
              );
            })}

            {/* Vertical Grid & X Axis Ticks */}
            {xTicks.map((val, i) => {
              const x = toX(val);
              const isRegimeThreshold = val === 1.25 || val === 1.85;
              return (
                <g key={`x-${i}`}>
                  <line
                    x1={x}
                    x2={x}
                    y1={PAD.top}
                    y2={PAD.top + PLOT_H}
                    stroke={isRegimeThreshold ? axisLineColor : gridLineColor}
                    strokeDasharray={isRegimeThreshold ? '3 3' : undefined}
                  />
                  <text
                    x={x}
                    y={PAD.top + PLOT_H + 18}
                    textAnchor="middle"
                    fill={textMuted}
                    fontSize="10"
                    fontFamily="JetBrains Mono, ui-monospace, monospace"
                  >
                    {val.toFixed(2).replace(/\.00$/, '')}×
                  </text>
                </g>
              );
            })}

            {/* Quadrant Regime Labels */}
            <text
              x={PAD.left + 10}
              y={PAD.top + 16}
              fill={textSubtle}
              fontSize="10.5"
              fontWeight="600"
            >
              Quiet Accumulation
            </text>
            <text
              x={PAD.left + PLOT_W - 10}
              y={PAD.top + 16}
              textAnchor="end"
              fill={textSubtle}
              fontSize="10.5"
              fontWeight="600"
            >
              Breakout Expansion
            </text>
            <text
              x={PAD.left + 10}
              y={PAD.top + PLOT_H - 10}
              fill={textSubtle}
              fontSize="10.5"
              fontWeight="600"
            >
              Low-Vol Drift
            </text>
            <text
              x={PAD.left + PLOT_W - 10}
              y={PAD.top + PLOT_H - 10}
              textAnchor="end"
              fill={textSubtle}
              fontSize="10.5"
              fontWeight="600"
            >
              Volatility Flush / Stress
            </text>

            {/* Axis Titles */}
            <text
              x={PAD.left + PLOT_W / 2}
              y={VIEW_H - 8}
              textAnchor="middle"
              fill={textMuted}
              fontSize="10.5"
            >
              Volatility Expansion Ratio (Realized Range / 30D Realized Baseline)
            </text>

            {/* Zero Baseline Highlight */}
            <line
              x1={PAD.left}
              x2={PAD.left + PLOT_W}
              y1={zeroY}
              y2={zeroY}
              stroke={axisLineColor}
              strokeWidth="1"
            />

            {/* Live Instrument Nodes (unavailable instruments excluded) */}
            {plottedInstruments.map((inst) => {
              const cx = toX(inst.volatilityRatio);
              const cy = toY(inst.changePercent);
              const radius = Math.max(
                5.5,
                Math.min(16, 4.5 + Math.log10(Math.max(1e9, inst.weightUsd) / 1e9) * 2.4),
              );
              const isSelected = selectedSymbol === inst.symbol;
              const isHovered = hovered?.symbol === inst.symbol;
              const pos = inst.changePercent >= 0;
              const fill =
                Math.abs(inst.changePercent) < 0.15
                  ? theme === 'dark'
                    ? '#71717a'
                    : '#a1a1aa'
                  : pos
                    ? theme === 'dark'
                      ? '#22c58b'
                      : '#059669'
                    : theme === 'dark'
                      ? '#ef4466'
                      : '#dc2626';
              const isClusterHot =
                inst.volatilityCluster === 'extreme' || inst.volatilityCluster === 'elevated';

              return (
                <g
                  key={inst.symbol}
                  className="cursor-pointer"
                  onMouseEnter={() => setHovered(inst)}
                  onMouseLeave={() =>
                    setHovered((prev) => (prev?.symbol === inst.symbol ? null : prev))
                  }
                  onClick={() => onSelect(inst.symbol)}
                  onDoubleClick={() => onOpenChart(inst.symbol)}
                >
                  {(isSelected || isHovered || isClusterHot) && (
                    <circle
                      cx={cx}
                      cy={cy}
                      r={radius + (isSelected || isHovered ? 5 : 3)}
                      fill="none"
                      stroke={
                        isSelected
                          ? theme === 'dark'
                            ? '#f4f4f6'
                            : '#111114'
                          : inst.volatilityCluster === 'extreme'
                            ? '#ef4466'
                            : '#f59e0b'
                      }
                      strokeWidth={isSelected ? 1.75 : 1}
                      strokeOpacity={isSelected || isHovered ? 0.9 : 0.55}
                    />
                  )}
                  <circle
                    cx={cx}
                    cy={cy}
                    r={radius}
                    fill={fill}
                    fillOpacity={isSelected || isHovered ? 0.95 : 0.72}
                    stroke={theme === 'dark' ? '#09090b' : '#ffffff'}
                    strokeWidth="1.25"
                  />
                  {(radius >= 9 || isSelected || isHovered || isClusterHot) && (
                    <text
                      x={cx}
                      y={cy - radius - 5}
                      textAnchor="middle"
                      fill={theme === 'dark' ? '#f4f4f6' : '#111114'}
                      fontSize="10"
                      fontWeight="600"
                      fontFamily="JetBrains Mono, ui-monospace, monospace"
                      className="pointer-events-none"
                    >
                      {inst.symbol}
                    </text>
                  )}
                </g>
              );
            })}
          </svg>

          {/* Crisp Floating Hover Callout */}
          {hovered && (
            <div className="pointer-events-none absolute top-4 left-4 z-20 px-3 py-2 rounded-[8px] border border-[var(--tv-border-strong)] bg-[var(--tv-bg-elevated)]/95 backdrop-blur-md shadow-[0_12px_32px_rgba(0,0,0,0.35)] text-[11.5px] min-w-[215px]">
              <div className="flex items-baseline justify-between gap-3">
                <span className="font-semibold text-[var(--tv-text-primary)]">{hovered.symbol}</span>
                <span
                  className={`font-mono font-semibold tabular-nums ${
                    hovered.changePercent >= 0 ? 'text-[var(--tv-bull)]' : 'text-[var(--tv-bear)]'
                  }`}
                >
                  {hovered.changePercent >= 0 ? '+' : ''}
                  {hovered.changePercent.toFixed(2)}%
                </span>
              </div>
              <div className="text-[10.5px] text-[var(--tv-text-muted)] truncate mt-0.5">
                {hovered.name} · {hovered.sectorGroup}
                {hovered.feedStatus === 'delayed' ? ' · Delayed' : ''}
              </div>
              <div className="mt-1.5 pt-1.5 border-t border-[var(--tv-border)] flex items-center justify-between text-[10.5px] font-mono tabular-nums text-[var(--tv-text-secondary)]">
                <span>Vol {hovered.volatilityRatio.toFixed(2)}×</span>
                <span>Range {hovered.realizedVolPct.toFixed(2)}%</span>
                <span>RVOL {hovered.rvol.toFixed(2)}×</span>
              </div>
              {hovered.baselineSource === 'rolling_30d' && (
                <div className="mt-1 text-[9.5px] font-mono text-[var(--tv-text-muted)]">
                  30D Realized Vol baseline: {hovered.baselineVolPct.toFixed(2)}%
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
