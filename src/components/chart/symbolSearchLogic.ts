import type { AssetClass, SymbolInfo } from '../../../shared/types';

export type AssetFilter = AssetClass | 'all';

export interface RemoteBatch {
  /** Trimmed query + filter the results were fetched for. */
  key: string;
  symbols: SymbolInfo[];
}

export function remoteKey(query: string, assetFilter: AssetFilter): string {
  return `${assetFilter}:${query.trim()}`;
}

/** Local catalog filter: substring match on symbol, name or exchange. */
export function filterCatalog(
  catalog: SymbolInfo[],
  query: string,
  assetFilter: AssetFilter,
): SymbolInfo[] {
  const q = query.trim().toLowerCase();
  return catalog.filter((item) => {
    if (assetFilter !== 'all' && item.assetClass !== assetFilter) return false;
    if (!q) return true;
    return (
      item.symbol.toLowerCase().includes(q) ||
      item.name.toLowerCase().includes(q) ||
      item.exchange.toLowerCase().includes(q)
    );
  });
}

/**
 * Local results first, then remote ones not already listed.
 * Remote results fetched for a different query/filter are ignored (stale).
 */
export function mergeResults(
  catalog: SymbolInfo[],
  query: string,
  assetFilter: AssetFilter,
  remote: RemoteBatch | null,
): SymbolInfo[] {
  const local = filterCatalog(catalog, query, assetFilter);
  if (!remote || remote.symbols.length === 0 || query.trim().length < 2) return local;
  if (remote.key !== remoteKey(query, assetFilter)) return local;

  const seen = new Set(local.map((s) => s.symbol.toUpperCase()));
  const combined = [...local];
  for (const item of remote.symbols) {
    if (assetFilter !== 'all' && item.assetClass !== assetFilter) continue;
    const upper = item.symbol.toUpperCase();
    if (!seen.has(upper)) {
      seen.add(upper);
      combined.push(item);
    }
  }
  return combined;
}

/** Next highlighted row for ArrowUp/ArrowDown/Home/End; wraps around. -1 = none. */
export function moveActiveIndex(current: number, key: string, length: number): number {
  if (length <= 0) return -1;
  switch (key) {
    case 'ArrowDown':
      return current < 0 || current >= length - 1 ? 0 : current + 1;
    case 'ArrowUp':
      return current <= 0 ? length - 1 : current - 1;
    case 'Home':
      return 0;
    case 'End':
      return length - 1;
    default:
      return current >= length ? length - 1 : current;
  }
}
