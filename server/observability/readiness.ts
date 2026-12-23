import { getWorkersHealth } from '../workers/index.js';
import { assertEncryptionReady } from '../security/cryptoEnvelope.js';
import type { MarketFeedHub } from '../market/feedHub.js';

export type ComponentState = 'ok' | 'degraded' | 'down';

export interface ComponentReadiness {
  state: ComponentState;
  /** Critical components make /readyz return 503 when `down`. */
  critical: boolean;
  detail?: string;
}

export interface ReadinessInput {
  db: { ok: boolean; error?: string };
  cache: { ok: boolean; error?: string };
  marketFeedHub?: MarketFeedHub | null;
}

export interface ReadinessReport {
  ready: boolean;
  components: Record<'db' | 'cache' | 'workers' | 'marketFeeds' | 'encryption', ComponentReadiness>;
}

function checkEncryption(): ComponentReadiness {
  try {
    assertEncryptionReady();
    return { state: 'ok', critical: true };
  } catch {
    return { state: 'down', critical: true, detail: 'Encryption key unavailable.' };
  }
}

function checkWorkers(): ComponentReadiness {
  try {
    const h = getWorkersHealth();
    if (!h.running) return { state: 'degraded', critical: false, detail: 'Background workers not running.' };
    const failing = [h.alertWorker, h.forwardTestWorker, h.retentionWorker, h.reconciliationWorker].some(
      (w) => !w.running,
    );
    return failing
      ? { state: 'degraded', critical: false, detail: 'One or more workers stopped.' }
      : { state: 'ok', critical: false };
  } catch {
    return { state: 'degraded', critical: false, detail: 'Worker health unavailable.' };
  }
}

function checkFeeds(hub: MarketFeedHub | null | undefined): ComponentReadiness {
  if (!hub) return { state: 'degraded', critical: false, detail: 'Market feed hub not attached.' };
  try {
    if (!hub.isRunning()) return { state: 'degraded', critical: false, detail: 'Market feeds not running.' };
    const s = hub.getFeedStatusSummary();
    return s.overallStatus === 'live'
      ? { state: 'ok', critical: false }
      : { state: 'degraded', critical: false, detail: `Feed status: ${s.overallStatus}.` };
  } catch {
    return { state: 'degraded', critical: false, detail: 'Feed status unavailable.' };
  }
}

/** Pure aggregation: ready unless a critical component is down. Details never include secrets. */
export function evaluateReadiness(input: ReadinessInput): ReadinessReport {
  const components: ReadinessReport['components'] = {
    db: { state: input.db.ok ? 'ok' : 'down', critical: true, ...(input.db.ok ? {} : { detail: 'Database check failed.' }) },
    cache: { state: input.cache.ok ? 'ok' : 'down', critical: true, ...(input.cache.ok ? {} : { detail: 'Cache check failed.' }) },
    workers: checkWorkers(),
    marketFeeds: checkFeeds(input.marketFeedHub),
    encryption: checkEncryption(),
  };
  const ready = Object.values(components).every((c) => !(c.critical && c.state === 'down'));
  return { ready, components };
}
