import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  Activity,
  AlertCircle,
  Bell,
  CheckCircle2,
  Globe,
  Pause,
  Play,
  Plus,
  Radio,
  RefreshCw,
  ShieldAlert,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import {
  apiClient,
  ApiError,
  type NotificationFeedItem,
} from '../../lib/apiClient';
import {
  useWorkspaceStore,
  type WorkspaceAlertKind,
  type WorkspacePriceAlert,
} from '../../state/workspaceStore';

type CreatableAlertKind = Extract<
  WorkspaceAlertKind,
  'price_above' | 'price_below' | 'volatility_cluster'
>;

type StreamFilter = 'all' | 'alerts' | 'execution' | 'webhooks' | 'backtest';
type SseStatus = 'connecting' | 'live' | 'reconnecting';

interface ChannelDeliveryBadge {
  channel: string;
  status: string;
  target?: string;
  httpStatus?: number;
  error?: string;
}

function extractDeliveries(item: NotificationFeedItem): ChannelDeliveryBadge[] {
  const data = item.data;
  if (!data || typeof data !== 'object') return [];
  const raw = (data as Record<string, unknown>).deliveries;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((d): d is Record<string, unknown> => Boolean(d) && typeof d === 'object')
    .map((d) => ({
      channel: String(d.channel ?? 'channel'),
      status: String(d.status ?? 'unknown'),
      target: typeof d.target === 'string' ? d.target : undefined,
      httpStatus: typeof d.httpStatus === 'number' ? d.httpStatus : undefined,
      error: typeof d.error === 'string' ? d.error : undefined,
    }));
}

function normalizeSseNotification(raw: Record<string, unknown>): NotificationFeedItem {
  const type = String(raw.type ?? 'notification');
  const category =
    raw.category === 'execution' || raw.category === 'alert' || raw.category === 'worker'
      ? raw.category
      : type === 'alert_triggered'
        ? 'alert'
        : 'execution';
  const symbol = typeof raw.symbol === 'string' ? raw.symbol : undefined;
  const createdAt =
    typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString();
  const id =
    typeof raw.id === 'string'
      ? raw.id
      : typeof raw.orderId === 'string'
        ? `${type}-${raw.orderId}-${createdAt}`
        : `${type}-${createdAt}-${Math.random().toString(36).slice(2, 7)}`;

  const severity: NotificationFeedItem['severity'] =
    raw.severity === 'critical' ||
    raw.severity === 'warning' ||
    raw.severity === 'success' ||
    raw.severity === 'info'
      ? raw.severity
      : type.includes('kill') || type.includes('rejected')
        ? 'critical'
        : type.includes('filled')
          ? 'success'
          : 'info';

  const title =
    typeof raw.title === 'string'
      ? raw.title
      : symbol
        ? `${symbol} · ${type.replace(/_/g, ' ').toUpperCase()}`
        : type.replace(/_/g, ' ').toUpperCase();

  return {
    id,
    category,
    type,
    userId: typeof raw.userId === 'string' ? raw.userId : undefined,
    symbol,
    title,
    message: typeof raw.message === 'string' ? raw.message : title,
    severity,
    deliveryStatus:
      typeof raw.deliveryStatus === 'string' ? raw.deliveryStatus : undefined,
    createdAt,
    data:
      raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data)
        ? (raw.data as Record<string, unknown>)
        : raw,
  };
}

function deliveryStatusChipClass(status: string): string {
  const lower = status.toLowerCase();
  if (lower === 'delivered') {
    return 'border-[var(--tv-bull)]/40 bg-[var(--tv-bull)]/12 text-[var(--tv-bull)]';
  }
  if (lower.includes('blocked_ssrf') || lower.includes('failed')) {
    return 'border-[var(--tv-bear)]/40 bg-[var(--tv-bear)]/12 text-[var(--tv-bear)]';
  }
  if (lower.includes('queued_no_smtp') || lower.includes('partial')) {
    return 'border-[var(--tv-warn)]/40 bg-[var(--tv-warn)]/12 text-[var(--tv-warn)]';
  }
  return 'border-[var(--tv-border)] bg-[var(--tv-bg-panel)] text-[var(--tv-text-muted)]';
}

function eventTypeBadgeClass(item: NotificationFeedItem): string {
  if (item.severity === 'critical' || item.type.includes('kill') || item.type.includes('reject')) {
    return 'bg-[var(--tv-bear)]/15 text-[var(--tv-bear)]';
  }
  if (item.severity === 'success' || item.type.includes('fill')) {
    return 'bg-[var(--tv-bull)]/15 text-[var(--tv-bull)]';
  }
  if (item.severity === 'warning') {
    return 'bg-[var(--tv-warn)]/15 text-[var(--tv-warn)]';
  }
  return 'bg-[var(--tv-accent)]/15 text-[var(--tv-accent)]';
}

function formatAlertSummary(alert: WorkspacePriceAlert): string {
  if (alert.kind === 'volatility_cluster') {
    const threshold = alert.volatilityThreshold ?? 1.85;
    return `${alert.symbol} · Vol ≥ ${threshold.toFixed(2)}×`;
  }
  if (alert.kind === 'strategy_signal') {
    return `${alert.symbol} · Strategy Signal`;
  }
  const arrow = alert.condition === 'below' || alert.kind === 'price_below' ? '≤' : '≥';
  return `${alert.symbol} ${arrow} ${alert.targetPrice}`;
}

function extractHostname(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return 'webhook';
  }
}

export function StrategyAlertsLogDrawer() {
  const symbol = useWorkspaceStore((s) => s.symbol);
  const bars = useWorkspaceStore((s) => s.bars);
  const alerts = useWorkspaceStore((s) => s.alerts);
  const alertsError = useWorkspaceStore((s) => s.alertsError);
  const backtestReport = useWorkspaceStore((s) => s.backtestReport);
  const createPersistedAlert = useWorkspaceStore((s) => s.createPersistedAlert);
  const toggleAlertActive = useWorkspaceStore((s) => s.toggleAlertActive);
  const deletePersistedAlert = useWorkspaceStore((s) => s.deletePersistedAlert);
  const clearAlertsError = useWorkspaceStore((s) => s.clearAlertsError);
  const refreshAlerts = useWorkspaceStore((s) => s.refreshAlerts);

  const lastClose = bars[bars.length - 1]?.close ?? 100;
  const [kind, setKind] = useState<CreatableAlertKind>('price_above');
  const [priceInput, setPriceInput] = useState(() =>
    (lastClose * 1.01).toFixed(lastClose < 10 ? 4 : 2),
  );
  const [volThreshold, setVolThreshold] = useState('1.85');
  const [cooldownInput, setCooldownInput] = useState('60');
  const [webhookInput, setWebhookInput] = useState('');
  const [noteInput, setNoteInput] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const [sseStatus, setSseStatus] = useState<SseStatus>('connecting');
  const [feedItems, setFeedItems] = useState<NotificationFeedItem[]>([]);
  const [feedError, setFeedError] = useState<string | null>(null);
  const [loadingRecent, setLoadingRecent] = useState(false);
  const [filter, setFilter] = useState<StreamFilter>('all');

  useEffect(() => {
    const decimals = lastClose < 10 ? 4 : 2;
    const mult = kind === 'price_below' ? 0.99 : 1.01;
    setPriceInput((lastClose * mult).toFixed(decimals));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol]);

  const loadRecentNotifications = useCallback(async () => {
    setLoadingRecent(true);
    setFeedError(null);
    try {
      const res = await apiClient.getRecentNotifications(80);
      if (res.ok) {
        setFeedItems(res.items);
      }
    } catch (err) {
      setFeedError(
        err instanceof ApiError ? err.message : 'Unable to load recent server notifications.',
      );
    } finally {
      setLoadingRecent(false);
    }
  }, []);

  useEffect(() => {
    void loadRecentNotifications();
  }, [loadRecentNotifications]);

  // Authenticated 24/7 per-user SSE stream (/api/notifications/stream)
  useEffect(() => {
    if (typeof EventSource === 'undefined') return;
    let active = true;
    const es = new EventSource('/api/notifications/stream', { withCredentials: true });

    const onConnected = () => {
      if (active) setSseStatus('live');
    };

    const onNotification = (event: MessageEvent) => {
      if (!active) return;
      setSseStatus('live');
      try {
        const parsed = JSON.parse(event.data) as Record<string, unknown>;
        const item = normalizeSseNotification(parsed);
        setFeedItems((prev) => {
          const withoutDup = prev.filter((existing) => existing.id !== item.id);
          return [item, ...withoutDup].slice(0, 120);
        });
        if (item.type === 'alert_triggered') {
          void refreshAlerts();
        }
      } catch {
        // Ignore malformed SSE payload
      }
    };

    es.onopen = () => {
      if (active) setSseStatus('live');
    };
    es.onerror = () => {
      if (active) setSseStatus('reconnecting');
    };
    es.addEventListener('connected', onConnected as EventListener);
    es.addEventListener('notification', onNotification as EventListener);

    return () => {
      active = false;
      es.removeEventListener('connected', onConnected as EventListener);
      es.removeEventListener('notification', onNotification as EventListener);
      es.close();
    };
  }, [refreshAlerts]);

  const handleCreateAlert = async (e: FormEvent) => {
    e.preventDefault();
    clearAlertsError();
    const cooldownSeconds = Math.max(0, Math.floor(Number(cooldownInput) || 60));

    if (kind === 'volatility_cluster') {
      const threshold = Number(volThreshold);
      if (!Number.isFinite(threshold) || threshold <= 0) return;
      setSubmitting(true);
      try {
        const ok = await createPersistedAlert({
          symbol,
          kind,
          threshold,
          cooldownSeconds,
          webhookUrl: webhookInput.trim() || undefined,
          note: noteInput.trim() || undefined,
        });
        if (ok) {
          setNoteInput('');
          setWebhookInput('');
        }
      } finally {
        setSubmitting(false);
      }
      return;
    }

    const target = Number(priceInput);
    if (!Number.isFinite(target) || target <= 0) return;
    setSubmitting(true);
    try {
      const ok = await createPersistedAlert({
        symbol,
        kind,
        targetPrice: target,
        cooldownSeconds,
        webhookUrl: webhookInput.trim() || undefined,
        note: noteInput.trim() || undefined,
      });
      if (ok) {
        setNoteInput('');
        setWebhookInput('');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const recentBacktestTrades = useMemo(
    () => backtestReport?.trades.slice(-20).reverse() ?? [],
    [backtestReport],
  );

  const filteredItems = useMemo(() => {
    if (filter === 'all') return feedItems;
    if (filter === 'alerts') {
      return feedItems.filter(
        (i) => i.category === 'alert' || i.type === 'alert_triggered',
      );
    }
    if (filter === 'execution') {
      return feedItems.filter(
        (i) => i.category === 'execution' || i.type !== 'alert_triggered',
      );
    }
    if (filter === 'webhooks') {
      return feedItems.filter((i) =>
        extractDeliveries(i).some((d) => d.channel === 'webhook' || d.channel === 'email'),
      );
    }
    return [];
  }, [feedItems, filter]);

  const activeAlertsCount = alerts.filter((a) => a.active !== false).length;
  const triggeredAlertsCount = alerts.filter((a) => a.triggered || (a.triggerCount ?? 0) > 0).length;

  return (
    <div
      data-testid="strategy-alerts-log-drawer"
      className="h-full grid grid-cols-1 lg:grid-cols-12 gap-2.5 p-2.5 bg-[var(--tv-bg-panel)] text-[12px] text-[var(--tv-text-primary)] min-h-0 overflow-hidden"
    >
      {/* Left: 24/7 Server-Side Persistent Alerts Manager */}
      <div className="lg:col-span-5 border border-[var(--tv-border)] rounded-[6px] bg-[var(--tv-bg-canvas)] p-2.5 flex flex-col min-h-0 gap-2">
        <div className="flex items-center justify-between gap-2 shrink-0">
          <span className="flex items-center gap-1.5 font-semibold text-[12px]">
            <Bell className="w-3.5 h-3.5 text-[var(--tv-accent)]" />
            <span>24/7 Server Alerts ({alerts.length})</span>
          </span>
          <span className="text-[10.5px] font-mono tabular-nums text-[var(--tv-text-muted)]">
            <span className="text-[var(--tv-bull)]">{activeAlertsCount} active</span>
            {' · '}
            <span>{triggeredAlertsCount} fired</span>
          </span>
        </div>

        <form onSubmit={(e) => void handleCreateAlert(e)} className="flex flex-col gap-1.5 shrink-0">
          <div className="flex items-center gap-1.5">
            <select
              data-testid="drawer-alert-kind-select"
              value={kind}
              onChange={(e) => setKind(e.target.value as CreatableAlertKind)}
              aria-label="Alert kind"
              className="h-[26px] px-1.5 rounded-[5px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[11px] text-[var(--tv-text-primary)] focus:outline-none focus:border-[var(--tv-accent)]"
            >
              <option value="price_above">≥ Price Above</option>
              <option value="price_below">≤ Price Below</option>
              <option value="volatility_cluster">Volatility Cluster</option>
            </select>

            {kind === 'volatility_cluster' ? (
              <input
                data-testid="drawer-alert-value-input"
                type="number"
                step="0.05"
                min="0.5"
                value={volThreshold}
                onChange={(e) => setVolThreshold(e.target.value)}
                placeholder="Ratio (e.g. 1.85)"
                aria-label="Volatility ratio threshold"
                className="w-[88px] h-[26px] px-2 rounded-[5px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[11px] font-mono tabular-nums text-[var(--tv-text-primary)] focus:outline-none focus:border-[var(--tv-accent)]"
              />
            ) : (
              <input
                data-testid="drawer-alert-value-input"
                type="number"
                step="any"
                value={priceInput}
                onChange={(e) => setPriceInput(e.target.value)}
                placeholder="Target price"
                aria-label="Alert target price"
                className="w-[96px] h-[26px] px-2 rounded-[5px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[11px] font-mono tabular-nums text-[var(--tv-text-primary)] focus:outline-none focus:border-[var(--tv-accent)]"
              />
            )}

            <input
              type="number"
              min="0"
              max="86400"
              value={cooldownInput}
              onChange={(e) => setCooldownInput(e.target.value)}
              title="Cooldown seconds"
              aria-label="Cooldown seconds"
              className="w-[54px] h-[26px] px-1.5 rounded-[5px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[11px] font-mono tabular-nums text-[var(--tv-text-primary)] focus:outline-none focus:border-[var(--tv-accent)]"
            />
            <span className="text-[10px] text-[var(--tv-text-muted)] shrink-0">s cd</span>

            <button
              type="submit"
              data-testid="drawer-alert-submit-btn"
              disabled={submitting}
              className="ml-auto h-[26px] px-2.5 rounded-[5px] bg-[var(--tv-cta-bg)] hover:bg-[var(--tv-cta-hover)] disabled:opacity-45 text-[var(--tv-cta-text)] text-[11px] font-semibold flex items-center gap-1 cursor-pointer shrink-0 transition-colors"
            >
              <Plus className="w-3 h-3" />
              <span>{submitting ? 'Saving' : 'Add'}</span>
            </button>
          </div>

          <div className="flex items-center gap-1.5">
            <div className="relative flex-1 min-w-0">
              <Globe className="w-3 h-3 text-[var(--tv-text-muted)] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="url"
                value={webhookInput}
                onChange={(e) => setWebhookInput(e.target.value)}
                placeholder="Optional HTTPS webhook URL…"
                aria-label="Webhook URL"
                className="w-full h-[25px] pl-6 pr-2 rounded-[5px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[11px] font-mono text-[var(--tv-text-primary)] placeholder:font-sans placeholder:text-[var(--tv-text-muted)] focus:outline-none focus:border-[var(--tv-accent)]"
              />
            </div>
            <input
              type="text"
              value={noteInput}
              onChange={(e) => setNoteInput(e.target.value)}
              placeholder="Desk note…"
              aria-label="Alert note"
              className="w-[130px] h-[25px] px-2 rounded-[5px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[11px] text-[var(--tv-text-primary)] placeholder:text-[var(--tv-text-muted)] focus:outline-none focus:border-[var(--tv-accent)]"
            />
          </div>
        </form>

        {alertsError && (
          <div
            role="alert"
            className="px-2 py-1.5 rounded-[5px] border border-[var(--tv-bear)]/40 bg-[var(--tv-bear)]/10 text-[var(--tv-bear)] text-[10.5px] flex items-center justify-between gap-2 shrink-0"
          >
            <span className="flex items-center gap-1.5 min-w-0 truncate">
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">{alertsError}</span>
            </span>
            <button
              type="button"
              onClick={clearAlertsError}
              className="cursor-pointer shrink-0 hover:opacity-80"
            >
              <X className="w-3 h-3" />
            </button>
          </div>
        )}

        <div className="flex-1 min-h-0 overflow-y-auto flex flex-col gap-1.5">
          {alerts.length === 0 ? (
            <div className="py-6 text-center text-[11px] text-[var(--tv-text-muted)]">
              No server-side alerts configured yet. Alerts run 24/7 on live market ticks even when
              browser tabs are closed.
            </div>
          ) : (
            alerts.map((a) => {
              const isActive = a.active !== false;
              return (
                <div
                  key={a.id}
                  data-testid={`drawer-alert-row-${a.id}`}
                  className={`px-2 py-1.5 rounded-[5px] border border-[var(--tv-border)] bg-[var(--tv-bg-elevated)] flex items-center justify-between gap-2 text-[11px] ${
                    !isActive ? 'opacity-60' : ''
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {a.kind === 'volatility_cluster' ? (
                        <Activity className="w-3 h-3 text-[var(--tv-accent)] shrink-0" />
                      ) : a.triggered ? (
                        <CheckCircle2 className="w-3 h-3 text-[var(--tv-bull)] shrink-0" />
                      ) : (
                        <Bell className="w-3 h-3 text-[var(--tv-warn)] shrink-0" />
                      )}
                      <span className="font-mono font-semibold tabular-nums text-[var(--tv-text-primary)]">
                        {formatAlertSummary(a)}
                      </span>
                      {(a.triggerCount ?? 0) > 0 && (
                        <span className="px-1.5 py-[1px] rounded-[4px] bg-[var(--tv-bull)]/15 text-[var(--tv-bull)] text-[9.5px] font-mono font-semibold">
                          ×{a.triggerCount}
                        </span>
                      )}
                      {a.webhookUrl && (
                        <span
                          title={a.webhookUrl}
                          className="inline-flex items-center gap-0.5 px-1.5 py-[1px] rounded-[4px] border border-[var(--tv-border)] bg-[var(--tv-bg-canvas)] text-[9.5px] font-mono text-[var(--tv-text-muted)]"
                        >
                          <Globe className="w-2.5 h-2.5" />
                          <span>{extractHostname(a.webhookUrl)}</span>
                        </span>
                      )}
                    </div>
                    {a.note && (
                      <div className="text-[10px] text-[var(--tv-text-muted)] truncate mt-0.5">
                        {a.note}
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      title={isActive ? 'Pause alert' : 'Resume alert'}
                      onClick={() => void toggleAlertActive(a.id)}
                      className={`p-1 rounded-[4px] hover:bg-[var(--tv-bg-hover)] cursor-pointer ${
                        isActive ? 'text-[var(--tv-bull)]' : 'text-[var(--tv-text-muted)]'
                      }`}
                    >
                      {isActive ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                    </button>
                    <button
                      type="button"
                      title="Delete alert"
                      onClick={() => void deletePersistedAlert(a.id)}
                      className="p-1 rounded-[4px] text-[var(--tv-text-muted)] hover:text-[var(--tv-bear)] hover:bg-[var(--tv-bear)]/10 cursor-pointer"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Right: Real-Time SSE Alert Deliveries, Webhook Statuses & Execution Audit Stream */}
      <div className="lg:col-span-7 border border-[var(--tv-border)] rounded-[6px] bg-[var(--tv-bg-canvas)] p-2.5 flex flex-col min-h-0 gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2">
            <span className="flex items-center gap-1.5 font-semibold text-[12px]">
              <Zap className="w-3.5 h-3.5 text-[var(--tv-bull)]" />
              <span>Live 24/7 Notifications &amp; Audit Stream</span>
            </span>
            <span
              data-testid="notifications-sse-status"
              className={`inline-flex items-center gap-1 px-1.5 py-[1px] rounded-[4px] border text-[10px] font-medium ${
                sseStatus === 'live'
                  ? 'border-[var(--tv-bull)]/40 bg-[var(--tv-bull)]/12 text-[var(--tv-bull)]'
                  : 'border-[var(--tv-warn)]/40 bg-[var(--tv-warn)]/12 text-[var(--tv-warn)]'
              }`}
            >
              <Radio className="w-2.5 h-2.5" />
              <span>
                {sseStatus === 'live'
                  ? 'SSE Live'
                  : sseStatus === 'connecting'
                    ? 'Connecting'
                    : 'Reconnecting'}
              </span>
            </span>
          </div>

          <div className="flex items-center gap-1">
            {(
              [
                ['all', `All (${feedItems.length})`],
                ['alerts', 'Alerts'],
                ['webhooks', 'Webhooks'],
                ['execution', 'Execution'],
                ['backtest', `Backtest (${recentBacktestTrades.length})`],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setFilter(key)}
                className={`h-[22px] px-2 rounded-[4px] text-[10.5px] font-medium transition-colors cursor-pointer ${
                  filter === key
                    ? 'bg-[var(--tv-bg-active)] text-[var(--tv-text-primary)] border border-[var(--tv-border-strong)]'
                    : 'text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)] hover:bg-[var(--tv-bg-hover)] border border-transparent'
                }`}
              >
                {label}
              </button>
            ))}
            <button
              type="button"
              title="Refresh notification history"
              disabled={loadingRecent}
              onClick={() => void loadRecentNotifications()}
              className="h-[22px] w-[22px] rounded-[4px] border border-[var(--tv-border)] bg-[var(--tv-bg-elevated)] hover:bg-[var(--tv-bg-hover)] text-[var(--tv-text-secondary)] flex items-center justify-center cursor-pointer disabled:opacity-45"
            >
              <RefreshCw className={`w-3 h-3 ${loadingRecent ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {feedError && (
          <div className="px-2.5 py-1.5 rounded-[5px] border border-[var(--tv-bear)]/40 bg-[var(--tv-bear)]/10 text-[var(--tv-bear)] text-[11px] shrink-0">
            {feedError}
          </div>
        )}

        <div className="flex-1 min-h-0 overflow-y-auto flex flex-col gap-1.5">
          {filter === 'backtest' ? (
            recentBacktestTrades.length === 0 ? (
              <div className="py-8 text-center text-[11px] text-[var(--tv-text-muted)]">
                Run a backtest in Strategy Tester to inspect historical trade signals here.
              </div>
            ) : (
              recentBacktestTrades.map((t) => (
                <div
                  key={`bt-${t.tradeNumber}`}
                  className="px-2.5 py-1.5 rounded-[5px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] flex items-center justify-between gap-2 font-mono text-[11px]"
                >
                  <span>
                    [BT #{t.tradeNumber}] {t.side.toUpperCase()} {t.entryPrice.toFixed(2)} →{' '}
                    {t.exitPrice.toFixed(2)} ({t.exitReason})
                  </span>
                  <span
                    className={
                      t.netProfit >= 0 ? 'text-[var(--tv-bull)]' : 'text-[var(--tv-bear)]'
                    }
                  >
                    {t.netProfit >= 0 ? '+' : ''}${t.netProfit.toFixed(2)}
                  </span>
                </div>
              ))
            )
          ) : filteredItems.length === 0 ? (
            <div className="py-8 text-center text-[11px] text-[var(--tv-text-muted)]">
              Listening on authenticated 24/7 notification stream. Server-side alert triggers,
              webhook deliveries, and order execution audits appear here in real time.
            </div>
          ) : (
            filteredItems.map((item) => {
              const deliveries = extractDeliveries(item);
              const isKill = item.type.includes('kill');
              return (
                <div
                  key={item.id}
                  data-testid={`notification-event-${item.id}`}
                  className="px-2.5 py-1.5 rounded-[5px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] flex flex-col gap-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      {isKill && (
                        <ShieldAlert className="w-3.5 h-3.5 text-[var(--tv-bear)] shrink-0" />
                      )}
                      <span
                        className={`px-1.5 py-[1px] rounded-[4px] text-[9.5px] font-mono uppercase font-semibold shrink-0 ${eventTypeBadgeClass(item)}`}
                      >
                        {item.type.replace(/_/g, ' ')}
                      </span>
                      {item.symbol && (
                        <span className="font-mono font-semibold text-[11px] text-[var(--tv-text-primary)] shrink-0">
                          {item.symbol}
                        </span>
                      )}
                      {item.deliveryStatus && (
                        <span
                          className={`px-1.5 py-[1px] rounded-[4px] border text-[9.5px] font-mono shrink-0 ${deliveryStatusChipClass(item.deliveryStatus)}`}
                        >
                          {item.deliveryStatus}
                        </span>
                      )}
                    </div>
                    <span className="text-[10px] font-mono tabular-nums text-[var(--tv-text-muted)] shrink-0">
                      {item.createdAt.slice(11, 19)} UTC
                    </span>
                  </div>

                  <div className="text-[11px] text-[var(--tv-text-secondary)] leading-snug">
                    {item.message}
                  </div>

                  {deliveries.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1 pt-0.5">
                      {deliveries.map((d, idx) => (
                        <span
                          key={`${item.id}-del-${idx}`}
                          title={d.error ?? d.target ?? d.status}
                          className={`inline-flex items-center gap-1 px-1.5 py-[1px] rounded-[4px] border text-[9.5px] font-mono ${deliveryStatusChipClass(d.status)}`}
                        >
                          <span>{d.channel}</span>
                          <span>:</span>
                          <span>{d.status}</span>
                          {d.httpStatus !== undefined && <span>({d.httpStatus})</span>}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
