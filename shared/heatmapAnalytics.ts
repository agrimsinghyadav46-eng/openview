import type {
  AssetClass,
  FeedStatus,
  HeatmapBaselineSource,
  HeatmapColorMode,
  HeatmapInstrument,
  HeatmapOpportunityKind,
  HeatmapSectorSummary,
  MarketHeatmapResponse,
  ThemeMode,
  VolatilityClusterLevel,
} from './types';

export interface RawHeatmapInstrumentInput {
  symbol: string;
  name: string;
  exchange: string;
  assetClass: AssetClass;
  sector?: string;
  price: number;
  change: number;
  changePercent: number;
  dayHigh: number;
  dayLow: number;
  volume: number;
  avgVolume30d: number;
  marketCap?: string;
  /** Baseline expected daily volatility fraction (e.g. 0.017 = 1.7%) */
  baselineDailyVol?: number;
  /** Baseline daily volatility percentage (e.g. 1.7 = 1.7%), e.g. from rolling 30d history */
  baselineVolPct?: number;
  /** Source of the baseline volatility estimate */
  baselineSource?: HeatmapBaselineSource;
  precision?: number;
  /** Explicit feed availability status */
  feedStatus?: FeedStatus;
  feedProvider?: string;
  feedReason?: string;
  staleSince?: number | null;
  hasLivePrice?: boolean;
}

export interface TreemapRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TreemapNode<T> extends TreemapRect {
  item: T;
}

const DEFAULT_WEIGHT_BY_CLASS: Record<AssetClass, number> = {
  stocks: 420e9,
  crypto: 140e9,
  indices: 950e9,
  metals: 360e9,
  forex: 310e9,
};

const DEFAULT_VOL_BY_CLASS: Record<AssetClass, number> = {
  stocks: 1.9,
  crypto: 3.4,
  indices: 0.9,
  metals: 1.35,
  forex: 0.48,
};

export function parseMarketCapUsd(
  marketCap?: string,
  assetClass: AssetClass = 'stocks',
  volume = 0,
  price = 0,
): number {
  if (marketCap) {
    const cleaned = marketCap.trim().toUpperCase().replace(/[$,\s]/g, '');
    const m = cleaned.match(/^(\d+(?:\.\d+)?)([TBMK])?$/);
    if (m) {
      const base = Number(m[1]);
      const suffix = m[2];
      if (Number.isFinite(base) && base > 0) {
        if (suffix === 'T') return base * 1e12;
        if (suffix === 'B') return base * 1e9;
        if (suffix === 'M') return base * 1e6;
        if (suffix === 'K') return base * 1e3;
        return base;
      }
    }
  }
  const fallback = DEFAULT_WEIGHT_BY_CLASS[assetClass] ?? 250e9;
  const notional = volume > 0 && price > 0 ? Math.min(fallback * 1.4, Math.max(fallback * 0.45, Math.sqrt(volume * price) * 1.2e6)) : fallback;
  return Math.max(1e9, Math.round(notional));
}

export function normalizeSectorGroup(sector?: string, assetClass: AssetClass = 'stocks'): string {
  if (assetClass === 'metals') return 'Metals';
  if (assetClass === 'crypto') return 'Digital Assets';
  if (assetClass === 'indices') return 'Global Indices';
  if (assetClass === 'forex') return 'Foreign Exchange';

  const s = (sector ?? '').toLowerCase();
  if (s.includes('semi') || s.includes('tech') || s.includes('software') || s.includes('cloud')) {
    return 'Technology & AI';
  }
  if (s.includes('finan') || s.includes('bank') || s.includes('capital') || s.includes('payment')) {
    return 'Financials';
  }
  if (s.includes('consumer') || s.includes('auto') || s.includes('comm') || s.includes('retail') || s.includes('media')) {
    return 'Consumer & Media';
  }
  if (s.includes('energy') || s.includes('oil') || s.includes('health') || s.includes('pharma') || s.includes('bio')) {
    return 'Energy & Health';
  }
  return 'Equities';
}

export function classifyVolatilityCluster(
  realizedVolPct: number,
  baselineVolPct: number,
): { ratio: number; cluster: VolatilityClusterLevel } {
  const safeBaseline = Math.max(0.15, Number.isFinite(baselineVolPct) ? baselineVolPct : 1.2);
  const safeRealized = Math.max(0, Number.isFinite(realizedVolPct) ? realizedVolPct : 0);
  const ratio = Number((safeRealized / safeBaseline).toFixed(2));

  if (ratio >= 1.85) return { ratio, cluster: 'extreme' };
  if (ratio >= 1.25) return { ratio, cluster: 'elevated' };
  if (ratio < 0.65) return { ratio, cluster: 'compressed' };
  return { ratio, cluster: 'normal' };
}

export function classifyOpportunity(params: {
  changePercent: number;
  sectorAvgChangePercent: number;
  volatilityRatio: number;
  volatilityCluster: VolatilityClusterLevel;
  rvol: number;
  rangePosition: number;
}): {
  kind: HeatmapOpportunityKind | null;
  label: string | null;
  score: number;
} {
  const { changePercent, sectorAvgChangePercent, volatilityRatio, volatilityCluster, rvol, rangePosition } = params;
  const relStrength = changePercent - sectorAvgChangePercent;

  // 1. Capitulation / Flush Reversal Watch
  if (changePercent <= -1.75 && (volatilityCluster === 'extreme' || volatilityRatio >= 1.55)) {
    const score = Math.min(99, Math.round(62 + Math.abs(changePercent) * 6 + volatilityRatio * 10));
    return {
      kind: 'reversal',
      label: 'Volatility Flush',
      score,
    };
  }

  // 2. Breakout Expansion
  if (changePercent >= 1.2 && (volatilityCluster === 'elevated' || volatilityCluster === 'extreme') && rvol >= 1.05) {
    const score = Math.min(99, Math.round(64 + changePercent * 7 + volatilityRatio * 8 + (rvol - 1) * 12));
    return {
      kind: 'breakout',
      label: 'Breakout Cluster',
      score,
    };
  }

  // 3. Sector Relative Strength Leader
  if (relStrength >= 0.85 && changePercent >= 0.6) {
    const score = Math.min(95, Math.round(55 + relStrength * 14 + Math.max(0, rvol - 0.8) * 10));
    return {
      kind: 'leader',
      label: 'Sector Leader',
      score,
    };
  }

  // 4. Volatility Compression / Squeeze Coil
  if (volatilityCluster === 'compressed' && (rangePosition >= 0.72 || rangePosition <= 0.28)) {
    const score = Math.min(92, Math.round(52 + (0.75 - volatilityRatio) * 45 + Math.abs(rangePosition - 0.5) * 30));
    return {
      kind: 'squeeze',
      label: 'Volatility Squeeze',
      score,
    };
  }

  return { kind: null, label: null, score: 0 };
}

/**
 * Bruls–Huizing–van Wijk squarified treemap layout engine.
 * Partitions `bounds` cleanly with minimal aspect-ratio distortion and zero overlap.
 */
export function computeSquarifiedTreemap<T extends { id: string; value: number }>(
  items: readonly T[],
  bounds: TreemapRect = { x: 0, y: 0, width: 100, height: 100 },
): Array<TreemapNode<T>> {
  const valid = items
    .map((item) => ({
      item,
      value: Number.isFinite(item.value) && item.value > 0 ? item.value : 0,
    }))
    .filter((entry) => entry.value > 0)
    .sort((a, b) => b.value - a.value);

  if (valid.length === 0 || bounds.width <= 0 || bounds.height <= 0) {
    return [];
  }

  const totalValue = valid.reduce((sum, entry) => sum + entry.value, 0);
  const totalArea = bounds.width * bounds.height;
  const scaled = valid.map((entry) => ({
    item: entry.item,
    area: (entry.value / totalValue) * totalArea,
  }));

  const result: Array<TreemapNode<T>> = [];

  function worstAspectRatio(row: Array<{ item: T; area: number }>, shortSide: number): number {
    if (row.length === 0 || shortSide <= 0) return Infinity;
    let sum = 0;
    let maxA = -Infinity;
    let minA = Infinity;
    for (const r of row) {
      sum += r.area;
      if (r.area > maxA) maxA = r.area;
      if (r.area < minA) minA = r.area;
    }
    if (sum <= 0 || minA <= 0) return Infinity;
    const s2 = shortSide * shortSide;
    const sum2 = sum * sum;
    return Math.max((s2 * maxA) / sum2, sum2 / (s2 * minA));
  }

  function layoutRow(row: Array<{ item: T; area: number }>, rect: TreemapRect): TreemapRect {
    const rowArea = row.reduce((s, r) => s + r.area, 0);
    if (rowArea <= 0) return rect;

    const horizontal = rect.width >= rect.height;
    if (horizontal) {
      const stripWidth = Math.min(rect.width, rowArea / Math.max(1e-9, rect.height));
      let cursorY = rect.y;
      for (let i = 0; i < row.length; i++) {
        const isLast = i === row.length - 1;
        const h = isLast
          ? Math.max(0, rect.y + rect.height - cursorY)
          : Math.max(0, row[i].area / Math.max(1e-9, stripWidth));
        result.push({
          item: row[i].item,
          x: rect.x,
          y: cursorY,
          width: stripWidth,
          height: h,
        });
        cursorY += h;
      }
      return {
        x: rect.x + stripWidth,
        y: rect.y,
        width: Math.max(0, rect.width - stripWidth),
        height: rect.height,
      };
    } else {
      const stripHeight = Math.min(rect.height, rowArea / Math.max(1e-9, rect.width));
      let cursorX = rect.x;
      for (let i = 0; i < row.length; i++) {
        const isLast = i === row.length - 1;
        const w = isLast
          ? Math.max(0, rect.x + rect.width - cursorX)
          : Math.max(0, row[i].area / Math.max(1e-9, stripHeight));
        result.push({
          item: row[i].item,
          x: cursorX,
          y: rect.y,
          width: w,
          height: stripHeight,
        });
        cursorX += w;
      }
      return {
        x: rect.x,
        y: rect.y + stripHeight,
        width: rect.width,
        height: Math.max(0, rect.height - stripHeight),
      };
    }
  }

  let remaining = { ...bounds };
  let row: Array<{ item: T; area: number }> = [];

  for (const node of scaled) {
    const shortSide = Math.min(remaining.width, remaining.height);
    if (row.length === 0) {
      row.push(node);
      continue;
    }
    const currentWorst = worstAspectRatio(row, shortSide);
    const nextWorst = worstAspectRatio([...row, node], shortSide);
    if (nextWorst <= currentWorst) {
      row.push(node);
    } else {
      remaining = layoutRow(row, remaining);
      row = [node];
    }
  }

  if (row.length > 0) {
    layoutRow(row, remaining);
  }

  return result;
}

export interface BuildHeatmapSnapshotOptions {
  updatedAt?: string;
  source?: MarketHeatmapResponse['source'];
  feedStatus?: FeedStatus;
  feedReason?: string;
  staleSince?: number | null;
  cached?: boolean;
}

export function buildHeatmapSnapshot(
  rawInputs: readonly RawHeatmapInstrumentInput[],
  options: BuildHeatmapSnapshotOptions = {},
): MarketHeatmapResponse {
  const updatedAt = options.updatedAt ?? new Date().toISOString();

  // Pass 1: enrich base volatility, feed status, and sector grouping
  const preliminary = rawInputs.map((raw) => {
    const hasValidPrice = Number.isFinite(raw.price) && raw.price > 0;
    const hasLivePrice =
      raw.hasLivePrice !== undefined
        ? raw.hasLivePrice && hasValidPrice
        : raw.feedStatus !== 'unavailable' && hasValidPrice;
    const feedStatus: FeedStatus = raw.feedStatus ?? (hasLivePrice ? 'live' : 'unavailable');
    const isUnavailable = feedStatus === 'unavailable' || !hasLivePrice;
    const sectorGroup = normalizeSectorGroup(raw.sector, raw.assetClass);
    const precision = raw.precision ?? (hasValidPrice ? (raw.price < 5 ? 4 : raw.price < 100 ? 3 : 2) : 2);

    const hasExplicitBaselinePct =
      raw.baselineVolPct !== undefined && Number.isFinite(raw.baselineVolPct) && raw.baselineVolPct > 0;
    const hasExplicitBaselineFrac =
      raw.baselineDailyVol !== undefined &&
      Number.isFinite(raw.baselineDailyVol) &&
      raw.baselineDailyVol > 0;

    if (isUnavailable) {
      const resolvedBaselinePct = hasExplicitBaselinePct
        ? Number(raw.baselineVolPct!.toFixed(2))
        : hasExplicitBaselineFrac
          ? Number((raw.baselineDailyVol! * 100).toFixed(2))
          : 0;
      const baselineSource: HeatmapBaselineSource =
        raw.baselineSource ?? (resolvedBaselinePct > 0 ? 'rolling_30d' : 'unavailable');
      const weightUsd = parseMarketCapUsd(raw.marketCap, raw.assetClass, 0, 0);

      return {
        symbol: raw.symbol,
        name: raw.name,
        exchange: raw.exchange,
        assetClass: raw.assetClass,
        sector: raw.sector ?? sectorGroup,
        sectorGroup,
        price: 0,
        change: 0,
        changePercent: 0,
        dayHigh: 0,
        dayLow: 0,
        volume: 0,
        avgVolume30d: Math.max(0, Number.isFinite(raw.avgVolume30d) ? raw.avgVolume30d : 0),
        rvol: 0,
        marketCap: raw.marketCap,
        weightUsd,
        realizedVolPct: 0,
        baselineVolPct: resolvedBaselinePct,
        baselineSource,
        volatilityRatio: 0,
        volatilityCluster: 'normal' as VolatilityClusterLevel,
        rangePosition: 0.5,
        precision,
        feedStatus: 'unavailable' as FeedStatus,
        feedProvider: raw.feedProvider,
        feedReason: raw.feedReason,
        staleSince: raw.staleSince ?? null,
        hasLivePrice: false,
      };
    }

    const price = raw.price;
    const high =
      Number.isFinite(raw.dayHigh) && raw.dayHigh > 0 ? Math.max(price, raw.dayHigh) : price;
    const low =
      Number.isFinite(raw.dayLow) && raw.dayLow > 0 ? Math.min(price, raw.dayLow) : price;
    const spread = Math.max(0, high - low);
    const rawRangeVolPct = (spread / price) * 100;
    const safeChangePercent = Number.isFinite(raw.changePercent) ? raw.changePercent : 0;
    // Blend intraday high-low range with directional move so thin early sessions still reflect shocks
    const realizedVolPct = Number(
      Math.max(rawRangeVolPct, Math.abs(safeChangePercent) * 1.15).toFixed(2),
    );

    let baselineVolPct: number;
    let baselineSource: HeatmapBaselineSource;
    if (hasExplicitBaselinePct) {
      baselineVolPct = Number(raw.baselineVolPct!.toFixed(2));
      baselineSource = raw.baselineSource ?? 'rolling_30d';
    } else if (hasExplicitBaselineFrac) {
      baselineVolPct = Number((raw.baselineDailyVol! * 100).toFixed(2));
      baselineSource = raw.baselineSource ?? 'rolling_30d';
    } else {
      baselineVolPct = Number((DEFAULT_VOL_BY_CLASS[raw.assetClass] ?? 1.5).toFixed(2));
      baselineSource = raw.baselineSource ?? 'insufficient_history';
    }

    const { ratio, cluster } = classifyVolatilityCluster(realizedVolPct, baselineVolPct);
    const safeVolume = Math.max(0, Number.isFinite(raw.volume) ? raw.volume : 0);
    const safeAvgVol = Math.max(0, Number.isFinite(raw.avgVolume30d) ? raw.avgVolume30d : 0);
    const rvol = safeAvgVol > 0 && safeVolume > 0 ? Number((safeVolume / safeAvgVol).toFixed(2)) : 1.0;
    const weightUsd = parseMarketCapUsd(raw.marketCap, raw.assetClass, safeVolume, price);
    const rangePosition = spread > 1e-9 ? Math.max(0, Math.min(1, (price - low) / spread)) : 0.5;

    return {
      symbol: raw.symbol,
      name: raw.name,
      exchange: raw.exchange,
      assetClass: raw.assetClass,
      sector: raw.sector ?? sectorGroup,
      sectorGroup,
      price,
      change: Number.isFinite(raw.change) ? raw.change : 0,
      changePercent: safeChangePercent,
      dayHigh: high,
      dayLow: low,
      volume: safeVolume,
      avgVolume30d: safeAvgVol,
      rvol,
      marketCap: raw.marketCap,
      weightUsd,
      realizedVolPct,
      baselineVolPct,
      baselineSource,
      volatilityRatio: ratio,
      volatilityCluster: cluster,
      rangePosition,
      precision,
      feedStatus,
      feedProvider: raw.feedProvider,
      feedReason: raw.feedReason,
      staleSince: raw.staleSince ?? null,
      hasLivePrice: true,
    };
  });

  const isPriced = (item: { feedStatus: FeedStatus; hasLivePrice: boolean }) =>
    item.feedStatus !== 'unavailable' && item.hasLivePrice;

  // Compute sector weighted change averages ONLY from priced instruments
  const sectorAvgMap = new Map<string, number>();
  const bySector = new Map<string, typeof preliminary>();
  for (const item of preliminary) {
    const arr = bySector.get(item.sectorGroup) ?? [];
    arr.push(item);
    bySector.set(item.sectorGroup, arr);
  }
  for (const [sectorGroup, list] of bySector.entries()) {
    const priced = list.filter(isPriced);
    if (priced.length === 0) {
      sectorAvgMap.set(sectorGroup, 0);
      continue;
    }
    const totalW = priced.reduce((s, x) => s + x.weightUsd, 0) || 1;
    const weightedChg = priced.reduce((s, x) => s + x.changePercent * x.weightUsd, 0) / totalW;
    sectorAvgMap.set(sectorGroup, weightedChg);
  }

  // Pass 2: finalize instruments with opportunity classification (unavailable instruments excluded)
  const instruments: HeatmapInstrument[] = preliminary.map((item) => {
    const opp = isPriced(item)
      ? classifyOpportunity({
          changePercent: item.changePercent,
          sectorAvgChangePercent: sectorAvgMap.get(item.sectorGroup) ?? 0,
          volatilityRatio: item.volatilityRatio,
          volatilityCluster: item.volatilityCluster,
          rvol: item.rvol,
          rangePosition: item.rangePosition,
        })
      : { kind: null, label: null, score: 0 };

    return {
      symbol: item.symbol,
      name: item.name,
      exchange: item.exchange,
      assetClass: item.assetClass,
      sector: item.sector,
      sectorGroup: item.sectorGroup,
      price: item.price,
      change: item.change,
      changePercent: item.changePercent,
      dayHigh: item.dayHigh,
      dayLow: item.dayLow,
      volume: item.volume,
      avgVolume30d: item.avgVolume30d,
      rvol: item.rvol,
      marketCap: item.marketCap,
      weightUsd: item.weightUsd,
      realizedVolPct: item.realizedVolPct,
      baselineVolPct: item.baselineVolPct,
      baselineSource: item.baselineSource,
      volatilityRatio: item.volatilityRatio,
      volatilityCluster: item.volatilityCluster,
      opportunityKind: opp.kind,
      opportunityLabel: opp.label,
      opportunityScore: opp.score,
      precision: item.precision,
      feedStatus: item.feedStatus,
      ...(item.feedProvider !== undefined ? { feedProvider: item.feedProvider } : {}),
      ...(item.feedReason !== undefined ? { feedReason: item.feedReason } : {}),
      staleSince: item.staleSince,
      hasLivePrice: item.hasLivePrice,
    };
  });

  // Build sector summaries (all instruments remain visible in sector structure; unavailable excluded from stats)
  const sectorGroupsMap = new Map<string, HeatmapInstrument[]>();
  for (const inst of instruments) {
    const list = sectorGroupsMap.get(inst.sectorGroup) ?? [];
    list.push(inst);
    sectorGroupsMap.set(inst.sectorGroup, list);
  }

  const sectors: HeatmapSectorSummary[] = Array.from(sectorGroupsMap.entries())
    .map(([sectorGroup, list]) => {
      const priced = list.filter(isPriced);
      const totalWeightUsd = list.reduce((s, x) => s + x.weightUsd, 0) || 1;
      const pricedWeightUsd = priced.reduce((s, x) => s + x.weightUsd, 0) || 1;

      const weightedChangePercent =
        priced.length > 0
          ? Number(
              (
                priced.reduce((s, x) => s + x.changePercent * x.weightUsd, 0) / pricedWeightUsd
              ).toFixed(2),
            )
          : 0;
      const avgVolatilityRatio =
        priced.length > 0
          ? Number(
              (priced.reduce((s, x) => s + x.volatilityRatio, 0) / priced.length).toFixed(2),
            )
          : 0;
      const avgRealizedVolPct =
        priced.length > 0
          ? Number(
              (priced.reduce((s, x) => s + x.realizedVolPct, 0) / priced.length).toFixed(2),
            )
          : 0;
      const dominantCluster: VolatilityClusterLevel =
        priced.length === 0
          ? 'normal'
          : avgVolatilityRatio >= 1.85
            ? 'extreme'
            : avgVolatilityRatio >= 1.25
              ? 'elevated'
              : avgVolatilityRatio < 0.65
                ? 'compressed'
                : 'normal';

      const topMover =
        priced.length > 0
          ? [...priced].sort((a, b) => Math.abs(b.changePercent) - Math.abs(a.changePercent))[0]
          : undefined;

      const liveCount = list.filter((x) => x.feedStatus === 'live' && x.hasLivePrice).length;
      const unavailableCount = list.length - priced.length;

      return {
        sectorGroup,
        assetClass: list[0].assetClass,
        count: list.length,
        liveCount,
        unavailableCount,
        advancing: priced.filter((x) => x.changePercent > 0.02).length,
        declining: priced.filter((x) => x.changePercent < -0.02).length,
        weightedChangePercent,
        avgVolatilityRatio,
        avgRealizedVolPct,
        dominantCluster,
        totalWeightUsd,
        topMoverSymbol: topMover?.symbol ?? list[0].symbol,
        topMoverChangePercent: topMover?.changePercent ?? 0,
      };
    })
    .sort((a, b) => b.totalWeightUsd - a.totalWeightUsd);

  const pricedAll = instruments.filter(isPriced);
  const liveCountAll = instruments.filter((x) => x.feedStatus === 'live' && x.hasLivePrice).length;
  const delayedCountAll = instruments.filter(
    (x) => (x.feedStatus === 'delayed' || x.feedStatus === 'reconnecting') && x.hasLivePrice,
  ).length;
  const unavailableCountAll = instruments.length - pricedAll.length;

  const totalWeightPriced = pricedAll.reduce((s, x) => s + x.weightUsd, 0) || 1;
  const weightedChangePercent =
    pricedAll.length > 0
      ? Number(
          (
            pricedAll.reduce((s, x) => s + x.changePercent * x.weightUsd, 0) / totalWeightPriced
          ).toFixed(2),
        )
      : 0;
  const avgVolatilityRatio =
    pricedAll.length > 0
      ? Number(
          (pricedAll.reduce((s, x) => s + x.volatilityRatio, 0) / pricedAll.length).toFixed(2),
        )
      : 0;

  const opportunities = pricedAll
    .filter((x) => x.opportunityKind !== null)
    .sort((a, b) => b.opportunityScore - a.opportunityScore)
    .slice(0, 8);

  const derivedFeedStatus: FeedStatus =
    options.feedStatus ??
    (pricedAll.length === 0
      ? 'unavailable'
      : liveCountAll > 0
        ? 'live'
        : instruments.some((x) => x.feedStatus === 'reconnecting')
          ? 'reconnecting'
          : 'delayed');

  const source: MarketHeatmapResponse['source'] =
    options.source ??
    (derivedFeedStatus === 'live'
      ? 'live'
      : derivedFeedStatus === 'unavailable'
        ? 'unavailable'
        : 'delayed');

  return {
    ok: true,
    updatedAt,
    source,
    feedStatus: derivedFeedStatus,
    ...(options.feedReason !== undefined ? { feedReason: options.feedReason } : {}),
    ...(options.staleSince !== undefined ? { staleSince: options.staleSince } : {}),
    ...(options.cached !== undefined ? { cached: options.cached } : {}),
    breadth: {
      total: instruments.length,
      liveCount: liveCountAll,
      delayedCount: delayedCountAll,
      unavailableCount: unavailableCountAll,
      advancing: pricedAll.filter((x) => x.changePercent > 0.02).length,
      declining: pricedAll.filter((x) => x.changePercent < -0.02).length,
      unchanged: pricedAll.filter((x) => Math.abs(x.changePercent) <= 0.02).length,
      weightedChangePercent,
      avgVolatilityRatio,
      elevatedCount: pricedAll.filter((x) => x.volatilityCluster === 'elevated').length,
      extremeCount: pricedAll.filter((x) => x.volatilityCluster === 'extreme').length,
      compressedCount: pricedAll.filter((x) => x.volatilityCluster === 'compressed').length,
    },
    sectors,
    instruments,
    opportunities,
  };
}

/**
 * Refined, institutional Noir Carbon & Swiss Alabaster heatmap color mapping.
 * Avoids harsh neon saturation while preserving immediate at-a-glance polarity & regime contrast.
 */
export function getHeatmapTilePalette(
  item: Pick<HeatmapInstrument, 'changePercent' | 'volatilityRatio' | 'volatilityCluster'> & {
    feedStatus?: FeedStatus;
    hasLivePrice?: boolean;
  },
  colorMode: HeatmapColorMode,
  theme: ThemeMode,
): { bg: string; border: string; primaryText: string; secondaryText: string } {
  if (item.feedStatus === 'unavailable' || item.hasLivePrice === false) {
    if (theme === 'dark') {
      return {
        bg: '#121216',
        border: '#202028',
        primaryText: '#71717a',
        secondaryText: '#52525b',
      };
    }
    return {
      bg: '#f4f4f6',
      border: '#e4e4e7',
      primaryText: '#5f5f69',
      secondaryText: '#52525b',
    };
  }
  if (colorMode === 'volatility') {
    const r = item.volatilityRatio;
    if (theme === 'dark') {
      if (r >= 1.85) {
        return { bg: '#6b1d2e', border: '#8c283e', primaryText: '#fff5f7', secondaryText: '#f7c5cf' };
      }
      if (r >= 1.45) {
        return { bg: '#5c3416', border: '#7a461e', primaryText: '#fff7ed', secondaryText: '#fed7aa' };
      }
      if (r >= 1.15) {
        return { bg: '#3b2e17', border: '#524020', primaryText: '#fef3c7', secondaryText: '#e5cf93' };
      }
      if (r >= 0.7) {
        return { bg: '#18181f', border: '#272732', primaryText: '#e4e4e7', secondaryText: '#a1a1aa' };
      }
      return { bg: '#121a24', border: '#1d2b3b', primaryText: '#dbeafe', secondaryText: '#93b4d8' };
    } else {
      if (r >= 1.85) {
        return { bg: '#dc2646', border: '#be1d3a', primaryText: '#ffffff', secondaryText: '#ffffff' };
      }
      if (r >= 1.45) {
        return { bg: '#b45309', border: '#92400e', primaryText: '#ffffff', secondaryText: '#ffffff' };
      }
      if (r >= 1.15) {
        return { bg: '#f5e1b5', border: '#e3c481', primaryText: '#452708', secondaryText: '#784610' };
      }
      if (r >= 0.7) {
        return { bg: '#f4f4f6', border: '#e4e4e7', primaryText: '#18181b', secondaryText: '#52525b' };
      }
      return { bg: '#e3ecf7', border: '#c5d7ee', primaryText: '#162d47', secondaryText: '#3b5c80' };
    }
  }

  // Performance mode — calibrated around ±3.5%
  const pct = item.changePercent;
  if (theme === 'dark') {
    if (pct >= 2.5) return { bg: '#0f5c41', border: '#157a57', primaryText: '#ecfdf5', secondaryText: '#a7f3d0' };
    if (pct >= 1.2) return { bg: '#124634', border: '#195e47', primaryText: '#ecfdf5', secondaryText: '#9ee7c6' };
    if (pct >= 0.35) return { bg: '#113026', border: '#194537', primaryText: '#e4f7ef', secondaryText: '#8ac7ae' };
    if (pct > -0.35) return { bg: '#17171d', border: '#25252f', primaryText: '#e4e4e7', secondaryText: '#a1a1aa' };
    if (pct > -1.2) return { bg: '#381620', border: '#4f202d', primaryText: '#fde8ed', secondaryText: '#e5a3b3' };
    if (pct > -2.5) return { bg: '#571b2a', border: '#732438', primaryText: '#fff1f4', secondaryText: '#f5b5c4' };
    return { bg: '#731f33', border: '#942842', primaryText: '#ffffff', secondaryText: '#fecdd7' };
  } else {
    if (pct >= 2.5) return { bg: '#0a6345', border: '#084d36', primaryText: '#ffffff', secondaryText: '#d1fae5' };
    if (pct >= 1.2) return { bg: '#0d7a56', border: '#0a6345', primaryText: '#ffffff', secondaryText: '#e6fff3' };
    if (pct >= 0.35) return { bg: '#d6f2e6', border: '#b2e3cf', primaryText: '#083b2a', secondaryText: '#145c43' };
    if (pct > -0.35) return { bg: '#f4f4f6', border: '#e4e4e7', primaryText: '#18181b', secondaryText: '#52525b' };
    if (pct > -1.2) return { bg: '#fce0e6', border: '#f5beca', primaryText: '#5c0e20', secondaryText: '#8c1d37' };
    if (pct > -2.5) return { bg: '#d93253', border: '#bf2644', primaryText: '#ffffff', secondaryText: '#ffffff' };
    return { bg: '#b81d3d', border: '#991530', primaryText: '#ffffff', secondaryText: '#ffffff' };
  }
}
