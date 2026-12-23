import { useEffect, useState, type FormEvent } from 'react';
import {
  Activity,
  AlertCircle,
  Bell,
  Globe,
  Pause,
  Play,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import {
  useWorkspaceStore,
  type WorkspaceAlertKind,
  type WorkspacePriceAlert,
} from '../../state/workspaceStore';

type CreatableAlertKind = Extract<
  WorkspaceAlertKind,
  'price_above' | 'price_below' | 'volatility_cluster'
>;

function extractHostname(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return 'webhook';
  }
}

function formatAlertSummary(alert: WorkspacePriceAlert): string {
  if (alert.kind === 'volatility_cluster') {
    const sigma = alert.volatilityThreshold ?? 2;
    return `${alert.symbol} · Vol ≥ ${sigma.toFixed(1)}σ`;
  }
  if (alert.kind === 'strategy_signal') {
    return `${alert.symbol} · Strategy Signal`;
  }
  const arrow = alert.condition === 'below' || alert.kind === 'price_below' ? '≤' : '≥';
  return `${alert.symbol} ${arrow} ${alert.targetPrice}`;
}

export function AlertsPanel() {
  const symbol = useWorkspaceStore((s) => s.symbol);
  const bars = useWorkspaceStore((s) => s.bars);
  const alerts = useWorkspaceStore((s) => s.alerts);
  const alertsError = useWorkspaceStore((s) => s.alertsError);
  const createPersistedAlert = useWorkspaceStore((s) => s.createPersistedAlert);
  const toggleAlertActive = useWorkspaceStore((s) => s.toggleAlertActive);
  const deletePersistedAlert = useWorkspaceStore((s) => s.deletePersistedAlert);
  const clearAlertsError = useWorkspaceStore((s) => s.clearAlertsError);

  const lastClose = bars[bars.length - 1]?.close ?? 100;
  const [kind, setKind] = useState<CreatableAlertKind>('price_above');
  const [priceStr, setPriceStr] = useState(() =>
    (lastClose * 1.02).toFixed(lastClose < 10 ? 4 : 2),
  );
  const [volThresholdStr, setVolThresholdStr] = useState('2.0');
  const [note, setNote] = useState('');
  const [webhookUrl, setWebhookUrl] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    const decimals = lastClose < 10 ? 4 : 2;
    const multiplier = kind === 'price_below' ? 0.98 : 1.02;
    setPriceStr((lastClose * multiplier).toFixed(decimals));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol]);

  const activeCount = alerts.filter((a) => a.active !== false).length;

  const handleKindChange = (nextKind: CreatableAlertKind) => {
    setKind(nextKind);
    if (nextKind === 'price_above' || nextKind === 'price_below') {
      const decimals = lastClose < 10 ? 4 : 2;
      const multiplier = nextKind === 'price_below' ? 0.98 : 1.02;
      setPriceStr((lastClose * multiplier).toFixed(decimals));
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    clearAlertsError();

    if (kind === 'volatility_cluster') {
      const threshold = Number(volThresholdStr);
      if (!Number.isFinite(threshold) || threshold <= 0) return;
      setSubmitting(true);
      try {
        const ok = await createPersistedAlert({
          symbol,
          kind,
          threshold,
          note: note.trim() || undefined,
          webhookUrl: webhookUrl.trim() || undefined,
        });
        if (ok) {
          setNote('');
          setWebhookUrl('');
        }
      } finally {
        setSubmitting(false);
      }
      return;
    }

    const targetPrice = Number(priceStr);
    if (!Number.isFinite(targetPrice) || targetPrice <= 0) return;
    setSubmitting(true);
    try {
      const ok = await createPersistedAlert({
        symbol,
        kind,
        targetPrice,
        note: note.trim() || undefined,
        webhookUrl: webhookUrl.trim() || undefined,
      });
      if (ok) {
        setNote('');
        setWebhookUrl('');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      data-testid="alerts-panel"
      className="h-full flex flex-col min-h-0 bg-[var(--tv-bg-panel)]"
    >
      {/* Header */}
      <div className="px-3.5 py-2.5 border-b border-[var(--tv-border)] flex items-center justify-between shrink-0">
        <div className="flex items-center gap-1.5 font-semibold text-[13px] tracking-[-0.01em] text-[var(--tv-text-primary)]">
          <Bell className="w-3.5 h-3.5 text-[var(--tv-text-secondary)]" />
          <span>Alerts</span>
        </div>
        <span className="text-[11px] font-mono tabular-nums text-[var(--tv-text-muted)]">
          {activeCount} active · {alerts.length} total
        </span>
      </div>

      {/* Create Alert Form */}
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="p-3 border-b border-[var(--tv-border)] flex flex-col gap-2 text-[12px] shrink-0"
      >
        <div className="flex items-center justify-between text-[11px] text-[var(--tv-text-secondary)]">
          <span>
            New alert on{' '}
            <span className="text-[var(--tv-text-primary)] font-semibold font-mono">{symbol}</span>
          </span>
          <span className="font-mono tabular-nums text-[var(--tv-text-muted)]">
            Last {lastClose.toFixed(lastClose < 10 ? 4 : 2)}
          </span>
        </div>

        <div className="flex gap-1.5">
          <select
            data-testid="alert-kind-select"
            value={kind}
            onChange={(e) => handleKindChange(e.target.value as CreatableAlertKind)}
            aria-label="Alert condition"
            className="h-[30px] px-2 rounded-[6px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[11.5px] text-[var(--tv-text-primary)] cursor-pointer focus:outline-none focus:border-[var(--tv-accent)]"
          >
            <option value="price_above">Price Crossing Up</option>
            <option value="price_below">Price Crossing Down</option>
            <option value="volatility_cluster">Volatility Cluster</option>
          </select>

          {kind === 'volatility_cluster' ? (
            <div className="relative flex-1 min-w-0">
              <input
                data-testid="alert-value-input"
                type="number"
                step="0.1"
                min="0.5"
                max="10"
                value={volThresholdStr}
                onChange={(e) => setVolThresholdStr(e.target.value)}
                aria-label="Volatility sigma threshold"
                placeholder="2.0"
                className="w-full h-[30px] pl-2 pr-6 rounded-[6px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[12px] font-mono text-[var(--tv-text-primary)] tabular-nums focus:outline-none focus:border-[var(--tv-accent)]"
              />
              <span className="absolute right-2 top-1/2 -translate-y-1/2 text-[10.5px] font-mono text-[var(--tv-text-muted)] pointer-events-none">
                σ
              </span>
            </div>
          ) : (
            <input
              data-testid="alert-value-input"
              type="number"
              step="any"
              value={priceStr}
              onChange={(e) => setPriceStr(e.target.value)}
              aria-label="Alert target price"
              className="flex-1 min-w-0 h-[30px] px-2 rounded-[6px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[12px] font-mono text-[var(--tv-text-primary)] tabular-nums focus:outline-none focus:border-[var(--tv-accent)]"
            />
          )}
        </div>

        {/* Optional HTTPS Webhook URL */}
        <div className="relative">
          <Globe className="w-3 h-3 text-[var(--tv-text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            data-testid="alert-webhook-input"
            type="url"
            value={webhookUrl}
            onChange={(e) => setWebhookUrl(e.target.value)}
            placeholder="Optional HTTPS webhook URL (https://…)"
            aria-label="Optional HTTPS webhook URL"
            className="w-full h-[28px] pl-7 pr-2 rounded-[6px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[11.5px] font-mono text-[var(--tv-text-primary)] placeholder:font-sans placeholder:text-[var(--tv-text-muted)] focus:outline-none focus:border-[var(--tv-accent)]"
          />
        </div>

        <div className="flex gap-1.5">
          <input
            data-testid="alert-note-input"
            type="text"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Optional desk note…"
            aria-label="Alert note"
            className="flex-1 min-w-0 h-[30px] px-2.5 rounded-[6px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[12px] text-[var(--tv-text-primary)] placeholder:text-[var(--tv-text-muted)] focus:outline-none focus:border-[var(--tv-accent)]"
          />
          <button
            type="submit"
            data-testid="alert-submit-btn"
            disabled={submitting}
            className="h-[30px] px-3 rounded-[6px] bg-[var(--tv-cta-bg)] hover:bg-[var(--tv-cta-hover)] disabled:opacity-45 text-[var(--tv-cta-text)] text-[11.5px] font-semibold flex items-center gap-1 transition-colors cursor-pointer shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{submitting ? 'Saving' : 'Add'}</span>
          </button>
        </div>

        {alertsError && (
          <div
            role="alert"
            data-testid="alert-error-banner"
            className="px-2.5 py-2 rounded-[6px] border border-[var(--tv-bear)]/40 bg-[var(--tv-bear)]/10 text-[var(--tv-bear)] text-[11px] flex items-start justify-between gap-2"
          >
            <span className="flex items-start gap-1.5 leading-snug">
              <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>{alertsError}</span>
            </span>
            <button
              type="button"
              aria-label="Dismiss alert error"
              onClick={clearAlertsError}
              className="text-[var(--tv-bear)] hover:opacity-80 cursor-pointer shrink-0"
            >
              <X className="w-3 h-3" />
            </button>
          </div>
        )}
      </form>

      {/* Alerts List */}
      <div className="flex-1 min-h-0 overflow-y-auto p-2.5 flex flex-col gap-1.5 text-[12px]">
        {alerts.length === 0 ? (
          <div className="py-10 px-4 text-center text-[11.5px] text-[var(--tv-text-muted)] leading-relaxed">
            No persisted alerts yet. Create a price crossing or volatility cluster alert above.
          </div>
        ) : (
          alerts.map((a) => {
            const isActive = a.active !== false;
            const isVol = a.kind === 'volatility_cluster';
            return (
              <div
                key={a.id}
                data-testid={`alert-row-${a.id}`}
                className={`px-2.5 py-2 rounded-[6px] border border-[var(--tv-border)] bg-[var(--tv-bg-elevated)] flex items-start justify-between gap-2 transition-opacity ${
                  !isActive ? 'opacity-60' : ''
                }`}
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-center flex-wrap gap-1.5">
                    {isVol && (
                      <Activity className="w-3 h-3 text-[var(--tv-accent)] shrink-0" />
                    )}
                    <span className="font-mono font-semibold text-[11.5px] tabular-nums text-[var(--tv-text-primary)]">
                      {formatAlertSummary(a)}
                    </span>

                    {a.triggered && (
                      <span className="px-1.5 py-[1px] rounded-[4px] bg-[var(--tv-bull)]/15 text-[var(--tv-bull)] text-[9.5px] font-semibold uppercase tracking-[0.04em]">
                        Triggered
                      </span>
                    )}

                    {!isActive && (
                      <span className="px-1.5 py-[1px] rounded-[4px] bg-[var(--tv-bg-active)] text-[var(--tv-text-muted)] text-[9.5px] font-medium uppercase tracking-[0.04em]">
                        Paused
                      </span>
                    )}

                    {a.pending && (
                      <span className="text-[10px] font-mono text-[var(--tv-text-muted)]">
                        Syncing…
                      </span>
                    )}
                  </div>

                  {a.note && (
                    <div className="text-[11px] text-[var(--tv-text-secondary)] truncate">
                      {a.note}
                    </div>
                  )}

                  {a.webhookUrl && (
                    <div
                      title={a.webhookUrl}
                      className="inline-flex items-center gap-1 text-[10px] font-mono text-[var(--tv-text-muted)] max-w-full"
                    >
                      <Globe className="w-2.5 h-2.5 shrink-0" />
                      <span className="truncate">{extractHostname(a.webhookUrl)}</span>
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-0.5 shrink-0">
                  <button
                    type="button"
                    data-testid={`alert-toggle-${a.id}`}
                    disabled={a.pending}
                    title={isActive ? 'Pause alert' : 'Resume alert'}
                    aria-label={isActive ? `Pause alert ${a.symbol}` : `Resume alert ${a.symbol}`}
                    onClick={() => void toggleAlertActive(a.id)}
                    className={`p-1 rounded-[4px] transition-colors cursor-pointer disabled:opacity-40 ${
                      isActive
                        ? 'text-[var(--tv-bull)] hover:bg-[var(--tv-bg-hover)]'
                        : 'text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)] hover:bg-[var(--tv-bg-hover)]'
                    }`}
                  >
                    {isActive ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                  </button>

                  <button
                    type="button"
                    data-testid={`alert-delete-${a.id}`}
                    disabled={a.pending}
                    title="Delete alert"
                    aria-label={`Delete alert ${a.symbol}`}
                    onClick={() => void deletePersistedAlert(a.id)}
                    className="p-1 rounded-[4px] text-[var(--tv-text-muted)] hover:text-[var(--tv-bear)] hover:bg-[var(--tv-bear)]/10 transition-colors cursor-pointer disabled:opacity-40"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
