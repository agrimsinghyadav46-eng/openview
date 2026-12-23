import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Loader2, RefreshCw, WifiOff } from 'lucide-react';
import { onNetworkFailure, onServiceDegraded, type ServiceDegradedEvent } from '../../lib/apiClient';
import { onMarketStreamFeedStatus } from '../../lib/marketStream';
import { useAuthStore } from '../../state/authStore';
import { useWorkspaceStore } from '../../state/workspaceStore';

export const TV_ULTRA_RECONNECTED_EVENT = 'tv-ultra:reconnected';

const INITIAL_RETRY_SECONDS = 5;
const MAX_RETRY_SECONDS = 15;
const HEALTHZ_TIMEOUT_MS = 5000;
const PROBE_DEBOUNCE_MS = 1500;

async function probeBackendHealth(): Promise<boolean> {
  if (typeof globalThis.fetch !== 'function') return true;
  const controller =
    typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller
    ? window.setTimeout(() => controller.abort(), HEALTHZ_TIMEOUT_MS)
    : null;
  try {
    const res = await globalThis.fetch('/healthz', {
      method: 'GET',
      cache: 'no-store',
      credentials: 'include',
      signal: controller?.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    if (timer !== null) {
      window.clearTimeout(timer);
    }
  }
}

export function ConnectionRecoveryBanner() {
  const feedStatus = useWorkspaceStore((s) => s.feedStatus);
  const streamStatus = useWorkspaceStore((s) => s.streamStatus);

  const [browserOnline, setBrowserOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true,
  );
  const [backendReachable, setBackendReachable] = useState<boolean>(true);
  const [checking, setChecking] = useState<boolean>(false);
  const [retryCountdown, setRetryCountdown] = useState<number>(INITIAL_RETRY_SECONDS);
  const [lastFailureReason, setLastFailureReason] = useState<string | null>(null);
  const [degraded, setDegraded] = useState<ServiceDegradedEvent | null>(null);

  const checkingRef = useRef<boolean>(false);
  const lastProbeAtRef = useRef<number>(0);
  const retryIntervalRef = useRef<number>(INITIAL_RETRY_SECONDS);
  const wasDisconnectedRef = useRef<boolean>(false);

  const isDisconnected = !browserOnline || !backendReachable;

  useEffect(() => {
    if (isDisconnected) {
      wasDisconnectedRef.current = true;
    }
  }, [isDisconnected]);

  const rehydrateWorkspace = useCallback(() => {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(TV_ULTRA_RECONNECTED_EVENT));
    }
    const authState = useAuthStore.getState();
    if (authState.status === 'authenticated') {
      void useWorkspaceStore.getState().initializeWorkspace();
    } else {
      void authState.hydrate();
    }
  }, []);

  const runHealthCheck = useCallback(
    async (opts?: { force?: boolean; reason?: string; rehydrateOnSuccess?: boolean }) => {
      const now = Date.now();
      if (!opts?.force && checkingRef.current) return;
      if (!opts?.force && now - lastProbeAtRef.current < PROBE_DEBOUNCE_MS) return;

      checkingRef.current = true;
      lastProbeAtRef.current = now;
      setChecking(true);

      try {
        const healthy = await probeBackendHealth();
        if (healthy) {
          const shouldRehydrate =
            opts?.rehydrateOnSuccess === true || wasDisconnectedRef.current;
          wasDisconnectedRef.current = false;
          retryIntervalRef.current = INITIAL_RETRY_SECONDS;
          setBrowserOnline(true);
          setBackendReachable(true);
          setLastFailureReason(null);
          setRetryCountdown(INITIAL_RETRY_SECONDS);
          if (shouldRehydrate) {
            rehydrateWorkspace();
          }
        } else {
          setBackendReachable(false);
          if (opts?.reason) {
            setLastFailureReason(opts.reason);
          }
          const nextDelay = opts?.force
            ? INITIAL_RETRY_SECONDS
            : Math.min(MAX_RETRY_SECONDS, retryIntervalRef.current + 3);
          retryIntervalRef.current = nextDelay;
          setRetryCountdown(nextDelay);
        }
      } finally {
        checkingRef.current = false;
        setChecking(false);
      }
    },
    [rehydrateWorkspace],
  );

  // Listen to browser online / offline events
  useEffect(() => {
    const handleOffline = () => {
      wasDisconnectedRef.current = true;
      setBrowserOnline(false);
      setLastFailureReason('Browser network connection offline.');
      retryIntervalRef.current = INITIAL_RETRY_SECONDS;
      setRetryCountdown(INITIAL_RETRY_SECONDS);
    };

    const handleOnline = () => {
      setBrowserOnline(true);
      void runHealthCheck({
        force: true,
        rehydrateOnSuccess: true,
        reason: 'Verifying TV Ultra backend reachability…',
      });
    };

    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
    return () => {
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
    };
  }, [runHealthCheck]);

  // Monitor SSE feedStatus / streamStatus reconnect transitions via /healthz probe
  useEffect(() => {
    if (feedStatus === 'reconnecting' || streamStatus === 'reconnecting') {
      void runHealthCheck({
        reason: 'Live stream disconnected — checking backend health.',
      });
    }
  }, [feedStatus, streamStatus, runHealthCheck]);

  // Subscribe directly to SSE market stream feed status events
  useEffect(() => {
    return onMarketStreamFeedStatus((payload) => {
      if (payload.feedStatus === 'reconnecting') {
        void runHealthCheck({
          reason: payload.reason ?? 'Market stream interrupted.',
        });
      }
    });
  }, [runHealthCheck]);

  // Subscribe to failed network fetches from apiFetch
  useEffect(() => {
    return onNetworkFailure((ev) => {
      void runHealthCheck({
        reason: ev.message || 'Backend request failed.',
      });
    });
  }, [runHealthCheck]);

  // Backend answered 503 (dependency down) or 429 (rate limited): show a soft notice, auto-clear after retry window.
  useEffect(() => onServiceDegraded(setDegraded), []);
  useEffect(() => {
    if (!degraded) return;
    const timer = window.setTimeout(() => setDegraded(null), degraded.retryAfterSeconds * 1000);
    return () => window.clearTimeout(timer);
  }, [degraded]);

  // Live 1-second retry countdown while offline or server unreachable
  useEffect(() => {
    if (!isDisconnected) return;
    const timer = window.setInterval(() => {
      setRetryCountdown((prev) => {
        if (prev <= 1) {
          void runHealthCheck({ force: true, rehydrateOnSuccess: true });
          return retryIntervalRef.current;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isDisconnected, runHealthCheck]);

  if (!isDisconnected) {
    if (!degraded) return null;
    return (
      <div
        role="status"
        aria-live="polite"
        data-testid="service-degraded-banner"
        className="fixed top-0 inset-x-0 z-[70] min-h-[36px] px-4 py-1.5 border-b border-[var(--tv-border-strong)] bg-[var(--tv-bg-elevated)]/95 backdrop-blur-md shadow-[0_10px_28px_rgba(0,0,0,0.3)] flex items-center gap-2.5 text-[12px] text-[var(--tv-text-primary)]"
      >
        <AlertTriangle className="w-3.5 h-3.5 text-[var(--tv-text-secondary)] shrink-0" strokeWidth={1.75} />
        <span className="font-semibold tracking-[-0.01em] whitespace-nowrap">
          {degraded.status === 429 ? 'Too many requests' : 'Service temporarily degraded'}
        </span>
        <span className="text-[11.5px] text-[var(--tv-text-secondary)] truncate">
          {degraded.status === 429
            ? `Slowing down. Trying again in about ${degraded.retryAfterSeconds}s.`
            : `Some features are unavailable. Retrying automatically in about ${degraded.retryAfterSeconds}s.`}
        </span>
      </div>
    );
  }

  const headline = !browserOnline
    ? 'Offline'
    : 'Reconnecting to TV Ultra backend…';

  const detail = !browserOnline
    ? 'Network link lost. Terminal data will resume automatically once online.'
    : (lastFailureReason ?? 'Backend health probe unreachable.');

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="connection-recovery-banner"
      className="fixed top-0 inset-x-0 z-[70] min-h-[36px] px-4 py-1.5 border-b border-[var(--tv-border-strong)] bg-[var(--tv-bg-elevated)]/95 backdrop-blur-md shadow-[0_10px_28px_rgba(0,0,0,0.3)] flex items-center justify-between gap-3 text-[12px] text-[var(--tv-text-primary)]"
    >
      <div className="flex items-center gap-2.5 min-w-0">
        <span className="w-[6px] h-[6px] rounded-full bg-[var(--tv-bear)] animate-pulse shrink-0" />
        <WifiOff
          className="w-3.5 h-3.5 text-[var(--tv-text-secondary)] shrink-0"
          strokeWidth={1.75}
        />
        <span className="font-semibold tracking-[-0.01em] text-[var(--tv-text-primary)] whitespace-nowrap">
          {headline}
        </span>
        <span className="hidden md:inline text-[11.5px] text-[var(--tv-text-secondary)] truncate">
          {detail}
        </span>
      </div>

      <div className="flex items-center gap-3 shrink-0">
        <span
          data-testid="connection-retry-countdown"
          className="font-mono text-[11px] tabular-nums text-[var(--tv-text-muted)] whitespace-nowrap"
        >
          {checking ? 'Checking…' : `Retry in ${retryCountdown}s`}
        </span>
        <button
          type="button"
          data-testid="connection-reconnect-btn"
          disabled={checking}
          onClick={() =>
            void runHealthCheck({ force: true, rehydrateOnSuccess: true })
          }
          className="h-[24px] px-2.5 rounded-[5px] bg-[var(--tv-cta-bg)] hover:bg-[var(--tv-cta-hover)] disabled:opacity-50 text-[var(--tv-cta-text)] text-[11px] font-semibold tracking-[-0.01em] inline-flex items-center gap-1.5 transition-colors cursor-pointer"
        >
          {checking ? (
            <Loader2 className="w-3 h-3 animate-spin" />
          ) : (
            <RefreshCw className="w-3 h-3" strokeWidth={1.9} />
          )}
          <span>Reconnect Now</span>
        </button>
      </div>
    </div>
  );
}
