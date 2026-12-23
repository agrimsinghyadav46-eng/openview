import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  OctagonAlert,
  Pause,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import type {
  BrokerId,
  BrokerMode,
  ExecutionAccountSnapshot,
  OrderDto,
  OrderSide,
  OrderSubmitRequest,
  OrderType,
  PositionDto,
  TradingBotStatus,
} from '../../../shared/executionTypes';
import { apiClient, ApiError, type WorkersHealthSummary } from '../../lib/apiClient';
import { useWorkspaceStore } from '../../state/workspaceStore';

type DeskSubTab = 'positions' | 'open_orders' | 'fills' | 'ledger' | 'audit' | 'bots';

interface BrokerOption {
  key: string;
  label: string;
  mode: BrokerMode;
  brokerId: BrokerId;
}

const BROKER_OPTIONS: readonly BrokerOption[] = [
  { key: 'paper:paper', label: 'Paper Execution', mode: 'paper', brokerId: 'paper' },
  { key: 'live:alpaca', label: 'Alpaca (Live)', mode: 'live', brokerId: 'alpaca' },
  { key: 'live:binance', label: 'Binance (Live)', mode: 'live', brokerId: 'binance' },
  { key: 'live:ibkr', label: 'IBKR (Live)', mode: 'live', brokerId: 'ibkr' },
] as const;

function generateIdempotencyKey(symbol: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `desk-${symbol.toUpperCase()}-${Date.now().toString(36)}-${rand}`;
}

function fmtUsd(n: number | undefined | null): string {
  if (n === undefined || n === null || !Number.isFinite(n)) return '—';
  const sign = n < 0 ? '-' : '';
  return `${sign}$${Math.abs(n).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function fmtNum(n: number | undefined | null, decimals = 4): string {
  if (n === undefined || n === null || !Number.isFinite(n)) return '—';
  return n.toLocaleString(undefined, {
    minimumFractionDigits: 0,
    maximumFractionDigits: decimals,
  });
}

function orderStatusClass(status: string): string {
  if (status === 'filled' || status === 'partially_filled') {
    return 'bg-[var(--tv-bull)]/15 text-[var(--tv-bull)] border-[var(--tv-bull)]/35';
  }
  if (status === 'rejected' || status === 'cancelled' || status === 'expired') {
    return 'bg-[var(--tv-bear)]/15 text-[var(--tv-bear)] border-[var(--tv-bear)]/35';
  }
  return 'bg-[var(--tv-accent)]/15 text-[var(--tv-accent)] border-[var(--tv-accent)]/35';
}

function botStatusClass(status: string): string {
  if (status === 'running') {
    return 'bg-[var(--tv-bull)]/15 text-[var(--tv-bull)] border-[var(--tv-bull)]/40';
  }
  if (status === 'paused' || status === 'stopped') {
    return 'bg-[var(--tv-warn)]/15 text-[var(--tv-warn)] border-[var(--tv-warn)]/40';
  }
  return 'bg-[var(--tv-bear)]/15 text-[var(--tv-bear)] border-[var(--tv-bear)]/40';
}

export function ForwardTestDemoDrawer() {
  const symbol = useWorkspaceStore((s) => s.symbol);
  const timeframe = useWorkspaceStore((s) => s.timeframe);
  const bars = useWorkspaceStore((s) => s.bars);
  const watchlist = useWorkspaceStore((s) => s.watchlist);
  const loadedStrategy = useWorkspaceStore((s) => s.loadedStrategy);
  const openConnectionsModal = useWorkspaceStore((s) => s.openConnectionsModal);

  const [snapshot, setSnapshot] = useState<ExecutionAccountSnapshot | null>(null);
  const [workersHealth, setWorkersHealth] = useState<WorkersHealthSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  // Order Ticket state
  const [side, setSide] = useState<OrderSide>('buy');
  const [orderType, setOrderType] = useState<OrderType>('market');
  const [qtyInput, setQtyInput] = useState('1');
  const [limitPriceInput, setLimitPriceInput] = useState('');
  const [stopPriceInput, setStopPriceInput] = useState('');
  const [stopLossInput, setStopLossInput] = useState('');
  const [takeProfitInput, setTakeProfitInput] = useState('');
  const [idempotencyKey, setIdempotencyKey] = useState(() => generateIdempotencyKey(symbol));

  // Sub-tabs & panels
  const [activeTab, setActiveTab] = useState<DeskSubTab>('positions');
  const [showRiskControls, setShowRiskControls] = useState(false);

  // Risk Controls inputs
  const [maxPosPctInput, setMaxPosPctInput] = useState('25');
  const [maxDailyDdInput, setMaxDailyDdInput] = useState('5');
  const [maxLeverageInput, setMaxLeverageInput] = useState('2');

  // Human-in-the-Loop Confirmation Dialog (mandatory before live broker order submit)
  const [pendingLiveOrder, setPendingLiveOrder] = useState<OrderSubmitRequest | null>(null);

  // Emergency Kill Switch Confirmation Dialog
  const [killDialogOpen, setKillDialogOpen] = useState(false);
  const [killFlattenPositions, setKillFlattenPositions] = useState(true);
  const [killReasonInput, setKillReasonInput] = useState('Manual Emergency Kill Switch');

  const liveMarkPrice = useMemo(() => {
    const barClose = bars[bars.length - 1]?.close;
    if (barClose && Number.isFinite(barClose) && barClose > 0) return barClose;
    const wl = watchlist.find((w) => w.symbol.toUpperCase() === symbol.toUpperCase());
    if (wl && Number.isFinite(wl.last) && wl.last > 0) return wl.last;
    return null;
  }, [bars, watchlist, symbol]);

  useEffect(() => {
    setIdempotencyKey(generateIdempotencyKey(symbol));
    if (liveMarkPrice) {
      const decimals = liveMarkPrice < 10 ? 4 : 2;
      setLimitPriceInput(liveMarkPrice.toFixed(decimals));
      setStopPriceInput(liveMarkPrice.toFixed(decimals));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol]);

  const refreshDesk = useCallback(async () => {
    setLoading(true);
    try {
      const [acctRes, workersRes] = await Promise.all([
        apiClient.getExecutionAccount({ limit: 150 }),
        apiClient.getWorkersStatus().catch(() => null),
      ]);
      if (acctRes.ok) {
        setSnapshot(acctRes);
        setMaxPosPctInput(String(acctRes.account.maxPositionPct));
        setMaxDailyDdInput(String(acctRes.account.maxDailyDrawdownPct));
        setMaxLeverageInput(String(acctRes.account.maxLeverage));
      }
      if (workersRes?.ok) {
        setWorkersHealth(workersRes.workers);
      }
    } catch (err) {
      setErrorMsg(
        err instanceof ApiError ? err.message : 'Unable to load execution account state.',
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshDesk();
  }, [refreshDesk]);

  // Auto-refresh on live SSE execution events
  useEffect(() => {
    if (typeof EventSource === 'undefined') return;
    const es = new EventSource('/api/notifications/stream', { withCredentials: true });
    const onNotif = (ev: MessageEvent) => {
      try {
        const parsed = JSON.parse(ev.data) as { category?: string; type?: string };
        if (parsed.category === 'execution' || parsed.type?.startsWith('order_') || parsed.type?.includes('kill')) {
          void refreshDesk();
        }
      } catch {
        // Ignore malformed event
      }
    };
    es.addEventListener('notification', onNotif as EventListener);
    return () => {
      es.removeEventListener('notification', onNotif as EventListener);
      es.close();
    };
  }, [refreshDesk]);

  const buildLatestPricesMap = (): Record<string, number> => {
    const map: Record<string, number> = {};
    for (const w of watchlist) {
      if (Number.isFinite(w.last) && w.last > 0) {
        map[w.symbol.toUpperCase()] = w.last;
      }
    }
    if (liveMarkPrice && liveMarkPrice > 0) {
      map[symbol.toUpperCase()] = liveMarkPrice;
    }
    return map;
  };

  const executeOrderRequest = async (req: OrderSubmitRequest) => {
    setBusyAction('submit-order');
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await apiClient.submitExecutionOrder(req);
      setIdempotencyKey(generateIdempotencyKey(symbol));
      setPendingLiveOrder(null);
      setStatusMsg(
        res.idempotentReplay
          ? `Idempotent replay: order ${res.order.id.slice(0, 8)} (${res.order.status})`
          : `Order ${res.order.side.toUpperCase()} ${res.order.qty} ${res.order.symbol} [${res.order.orderType}] → ${res.order.status.toUpperCase()}${
              res.order.avgFillPrice ? ` @ ${res.order.avgFillPrice}` : ''
            }`,
      );
      await refreshDesk();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'CONFIRMATION_REQUIRED') {
        setPendingLiveOrder(req);
        return;
      }
      setErrorMsg(err instanceof ApiError ? err.message : 'Order submission failed.');
      await refreshDesk();
    } finally {
      setBusyAction(null);
    }
  };

  const handleOrderTicketSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setStatusMsg(null);

    const qty = Number(qtyInput);
    if (!Number.isFinite(qty) || qty <= 0) {
      setErrorMsg('Quantity must be a positive number.');
      return;
    }

    const limitPrice =
      orderType === 'limit' || orderType === 'stop_limit' ? Number(limitPriceInput) : undefined;
    if (
      (orderType === 'limit' || orderType === 'stop_limit') &&
      (!Number.isFinite(limitPrice) || (limitPrice ?? 0) <= 0)
    ) {
      setErrorMsg('A valid positive Limit Price is required.');
      return;
    }

    const stopPrice =
      orderType === 'stop' || orderType === 'stop_limit' ? Number(stopPriceInput) : undefined;
    if (
      (orderType === 'stop' || orderType === 'stop_limit') &&
      (!Number.isFinite(stopPrice) || (stopPrice ?? 0) <= 0)
    ) {
      setErrorMsg('A valid positive Stop Price is required.');
      return;
    }

    const stopLoss = stopLossInput.trim() !== '' ? Number(stopLossInput) : undefined;
    if (stopLoss !== undefined && (!Number.isFinite(stopLoss) || stopLoss <= 0)) {
      setErrorMsg('Stop Loss price must be a positive number.');
      return;
    }

    const takeProfit = takeProfitInput.trim() !== '' ? Number(takeProfitInput) : undefined;
    if (takeProfit !== undefined && (!Number.isFinite(takeProfit) || takeProfit <= 0)) {
      setErrorMsg('Take Profit price must be a positive number.');
      return;
    }

    const req: OrderSubmitRequest = {
      accountId: snapshot?.account.id,
      idempotencyKey: idempotencyKey.trim() || generateIdempotencyKey(symbol),
      symbol,
      side,
      orderType,
      qty,
      ...(limitPrice !== undefined ? { limitPrice } : {}),
      ...(stopPrice !== undefined ? { stopPrice } : {}),
      ...(stopLoss !== undefined ? { stopLoss } : {}),
      ...(takeProfit !== undefined ? { takeProfit } : {}),
      ...(snapshot?.account.mode !== 'live' && liveMarkPrice ? { referencePrice: liveMarkPrice } : {}),
      actor: 'user',
    };

    // Mandatory Human-in-the-Loop confirmation before submitting LIVE broker orders
    if (snapshot?.account.mode === 'live') {
      setPendingLiveOrder(req);
      return;
    }

    await executeOrderRequest(req);
  };

  const handleConfirmLiveOrder = async () => {
    if (!pendingLiveOrder) return;
    await executeOrderRequest({
      ...pendingLiveOrder,
      confirmedByUser: true,
    });
  };

  const handleCancelOrder = async (order: OrderDto) => {
    setBusyAction(`cancel-${order.id}`);
    setErrorMsg(null);
    try {
      await apiClient.cancelExecutionOrder(order.id);
      setStatusMsg(`Cancelled order ${order.id.slice(0, 8)} (${order.symbol}).`);
      await refreshDesk();
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : 'Failed to cancel order.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleFlattenPosition = async (pos: PositionDto) => {
    const closeSide: OrderSide = pos.side === 'long' ? 'sell' : 'buy';
    const refPx = buildLatestPricesMap()[pos.symbol.toUpperCase()] ?? pos.markPrice;
    const req: OrderSubmitRequest = {
      accountId: pos.accountId,
      idempotencyKey: generateIdempotencyKey(`${pos.symbol}-flat`),
      symbol: pos.symbol,
      side: closeSide,
      orderType: 'market',
      qty: pos.qty,
      ...(snapshot?.account.mode !== 'live' && refPx > 0 ? { referencePrice: refPx } : {}),
      actor: 'user',
    };
    if (snapshot?.account.mode === 'live') {
      setPendingLiveOrder(req);
      return;
    }
    await executeOrderRequest(req);
  };

  const handleBrokerModeChange = async (optionKey: string) => {
    const opt = BROKER_OPTIONS.find((b) => b.key === optionKey);
    if (!opt || !snapshot) return;
    setBusyAction('broker-mode');
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await apiClient.switchExecutionBrokerMode({
        accountId: snapshot.account.id,
        mode: opt.mode,
        brokerId: opt.brokerId,
      });
      if (res.ok) {
        setStatusMsg(
          opt.mode === 'live'
            ? `Switched execution venue to ${opt.label}. Live orders require explicit confirmation.`
            : 'Switched execution venue back to Paper Execution.',
        );
        await refreshDesk();
      }
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : 'Failed to switch broker mode.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveRiskLimits = async (e: FormEvent) => {
    e.preventDefault();
    if (!snapshot) return;
    const maxPositionPct = Number(maxPosPctInput);
    const maxDailyDrawdownPct = Number(maxDailyDdInput);
    const maxLeverage = Number(maxLeverageInput);
    if (
      !Number.isFinite(maxPositionPct) ||
      !Number.isFinite(maxDailyDrawdownPct) ||
      !Number.isFinite(maxLeverage)
    ) {
      setErrorMsg('All risk limits must be valid positive numbers.');
      return;
    }
    setBusyAction('save-risk');
    setErrorMsg(null);
    try {
      await apiClient.updateExecutionRisk({
        accountId: snapshot.account.id,
        maxPositionPct,
        maxDailyDrawdownPct,
        maxLeverage,
      });
      setStatusMsg('Pre-trade risk limits updated and persisted.');
      setShowRiskControls(false);
      await refreshDesk();
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : 'Failed to update risk limits.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleEngageKillSwitch = async () => {
    setBusyAction('kill-switch');
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await apiClient.triggerExecutionKillSwitch({
        accountId: snapshot?.account.id,
        engage: true,
        reason: killReasonInput.trim() || 'Emergency Kill Switch engaged',
        flattenPositions: killFlattenPositions,
        latestPrices: buildLatestPricesMap(),
      });
      setKillDialogOpen(false);
      setStatusMsg(
        `Kill Switch engaged: ${res.cancelledOrders.length} open orders cancelled, ${res.killedBots.length} bots halted, ${res.flattenOrders.length} flatten orders submitted.`,
      );
      await refreshDesk();
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : 'Kill Switch request failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleResetKillSwitch = async () => {
    setBusyAction('reset-kill-switch');
    setErrorMsg(null);
    try {
      await apiClient.triggerExecutionKillSwitch({
        accountId: snapshot?.account.id,
        engage: false,
      });
      setStatusMsg('Kill Switch cleared. Order routing re-enabled.');
      await refreshDesk();
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : 'Failed to reset Kill Switch.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeployLoadedBot = async () => {
    if (!loadedStrategy) {
      setErrorMsg('Load or backtest a strategy in Strategy Tester first to deploy a 24/7 bot.');
      return;
    }
    setBusyAction('deploy-bot');
    setErrorMsg(null);
    try {
      await apiClient.createExecutionBot({
        accountId: snapshot?.account.id,
        name: loadedStrategy.spec.name,
        symbol: loadedStrategy.spec.symbol || symbol,
        timeframe: loadedStrategy.spec.timeframe || timeframe,
        status: 'running',
        config: {
          spec: loadedStrategy.spec,
          masterPrompt: loadedStrategy.masterPrompt,
        },
      });
      setStatusMsg(`Deployed 24/7 bot "${loadedStrategy.spec.name}" to PostgreSQL worker.`);
      setActiveTab('bots');
      await refreshDesk();
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : 'Failed to create trading bot.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleBotStatusChange = async (botId: string, nextStatus: TradingBotStatus) => {
    setBusyAction(`bot-${botId}`);
    setErrorMsg(null);
    try {
      await apiClient.updateExecutionBot(botId, { status: nextStatus });
      await refreshDesk();
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : 'Failed to update bot status.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteBot = async (botId: string) => {
    setBusyAction(`del-bot-${botId}`);
    setErrorMsg(null);
    try {
      await apiClient.deleteExecutionBot(botId);
      await refreshDesk();
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : 'Failed to delete bot.');
    } finally {
      setBusyAction(null);
    }
  };

  const account = snapshot?.account ?? null;
  const currentBrokerKey = account
    ? `${account.mode}:${account.brokerId}`
    : 'paper:paper';
  const isLiveMode = account?.mode === 'live';
  const openOrders = useMemo(
    () =>
      (snapshot?.orders ?? []).filter(
        (o) => o.status === 'open' || o.status === 'pending' || o.status === 'partially_filled',
      ),
    [snapshot?.orders],
  );

  return (
    <div
      data-testid="paper-execution-desk-drawer"
      className="h-full flex flex-col min-h-0 bg-[var(--tv-bg-panel)] text-[12px] text-[var(--tv-text-primary)] overflow-hidden relative"
    >
      {/* Top Institutional Execution Desk & Risk Bar */}
      <div className="px-3 py-2 border-b border-[var(--tv-border)] bg-[var(--tv-bg-panel)] flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex flex-wrap items-center gap-3 min-w-0">
          <div className="flex items-center gap-2">
            <span
              data-testid="execution-mode-badge"
              className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[5px] border text-[10.5px] font-semibold whitespace-nowrap ${
                isLiveMode
                  ? 'border-[var(--tv-bear)]/45 bg-[var(--tv-bear)]/12 text-[var(--tv-bear)]'
                  : 'border-[var(--tv-bull)]/40 bg-[var(--tv-bull)]/12 text-[var(--tv-bull)]'
              }`}
            >
              {isLiveMode ? (
                <ShieldAlert className="w-3 h-3" />
              ) : (
                <ShieldCheck className="w-3 h-3" />
              )}
              <span>{isLiveMode ? `LIVE · ${account?.brokerId.toUpperCase()}` : 'PAPER OMS'}</span>
            </span>

            <select
              data-testid="broker-mode-select"
              aria-label="Broker execution mode"
              disabled={busyAction !== null || !account}
              value={currentBrokerKey}
              onChange={(e) => void handleBrokerModeChange(e.target.value)}
              className="h-[26px] px-2 rounded-[5px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[11px] font-medium text-[var(--tv-text-primary)] cursor-pointer focus:outline-none focus:border-[var(--tv-accent)]"
            >
              {BROKER_OPTIONS.map((opt) => (
                <option key={opt.key} value={opt.key}>
                  {opt.label}
                </option>
              ))}
            </select>

            {isLiveMode && (
              <button
                type="button"
                onClick={() => openConnectionsModal()}
                className="h-[24px] px-2 rounded-[4px] border border-[var(--tv-border)] bg-[var(--tv-bg-elevated)] hover:bg-[var(--tv-bg-hover)] text-[10px] text-[var(--tv-text-secondary)] cursor-pointer"
              >
                Broker Keys
              </button>
            )}
          </div>

          {account && (
            <div className="flex flex-wrap items-center gap-3.5 text-[11.5px] font-mono tabular-nums">
              <span className="inline-flex items-baseline gap-1">
                <span className="text-[10px] text-[var(--tv-text-muted)] font-sans">Cash</span>
                <strong className="text-[var(--tv-text-primary)]">{fmtUsd(account.cashBalance)}</strong>
              </span>
              <span className="inline-flex items-baseline gap-1">
                <span className="text-[10px] text-[var(--tv-text-muted)] font-sans">Equity</span>
                <strong className="text-[var(--tv-text-primary)]">{fmtUsd(account.equity)}</strong>
              </span>
              <span className="inline-flex items-baseline gap-1">
                <span className="text-[10px] text-[var(--tv-text-muted)] font-sans">BP</span>
                <strong className="text-[var(--tv-text-secondary)]">{fmtUsd(account.buyingPower)}</strong>
              </span>
              <span className="inline-flex items-baseline gap-1">
                <span className="text-[10px] text-[var(--tv-text-muted)] font-sans">Realized</span>
                <strong
                  className={
                    account.realizedPnl >= 0 ? 'text-[var(--tv-bull)]' : 'text-[var(--tv-bear)]'
                  }
                >
                  {fmtUsd(account.realizedPnl)}
                </strong>
              </span>
              <span className="inline-flex items-baseline gap-1">
                <span className="text-[10px] text-[var(--tv-text-muted)] font-sans">Unrealized</span>
                <strong
                  className={
                    account.unrealizedPnl >= 0 ? 'text-[var(--tv-bull)]' : 'text-[var(--tv-bear)]'
                  }
                >
                  {fmtUsd(account.unrealizedPnl)}
                </strong>
              </span>
              <span className="inline-flex items-baseline gap-1">
                <span className="text-[10px] text-[var(--tv-text-muted)] font-sans">DD</span>
                <strong
                  className={
                    account.dailyDrawdownPct > account.maxDailyDrawdownPct * 0.7
                      ? 'text-[var(--tv-bear)]'
                      : 'text-[var(--tv-text-secondary)]'
                  }
                >
                  {account.dailyDrawdownPct.toFixed(2)}%/{account.maxDailyDrawdownPct}%
                </strong>
              </span>
            </div>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            data-testid="risk-controls-toggle-btn"
            onClick={() => setShowRiskControls((v) => !v)}
            className={`h-[26px] px-2.5 rounded-[5px] border text-[11px] font-medium flex items-center gap-1.5 cursor-pointer transition-colors ${
              showRiskControls
                ? 'border-[var(--tv-accent)] bg-[var(--tv-accent)]/12 text-[var(--tv-accent)]'
                : 'border-[var(--tv-border)] bg-[var(--tv-bg-elevated)] hover:bg-[var(--tv-bg-hover)] text-[var(--tv-text-secondary)]'
            }`}
          >
            <SlidersHorizontal className="w-3 h-3" />
            <span>Risk Limits</span>
          </button>

          <button
            type="button"
            title="Refresh execution account"
            disabled={loading}
            onClick={() => void refreshDesk()}
            className="h-[26px] w-[26px] rounded-[5px] border border-[var(--tv-border)] bg-[var(--tv-bg-elevated)] hover:bg-[var(--tv-bg-hover)] text-[var(--tv-text-secondary)] flex items-center justify-center cursor-pointer disabled:opacity-45"
          >
            <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
          </button>

          {account?.killSwitchEngaged ? (
            <button
              type="button"
              data-testid="reset-kill-switch-btn"
              disabled={busyAction !== null}
              onClick={() => void handleResetKillSwitch()}
              className="h-[26px] px-2.5 rounded-[5px] border border-[var(--tv-bull)]/50 bg-[var(--tv-bull)]/15 hover:bg-[var(--tv-bull)] hover:text-[var(--tv-on-bull)] text-[var(--tv-bull)] text-[11px] font-semibold flex items-center gap-1.5 cursor-pointer transition-colors"
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
              <span>Reset Kill Switch</span>
            </button>
          ) : (
            <button
              type="button"
              data-testid="paper-kill-switch-btn"
              disabled={busyAction !== null}
              onClick={() => setKillDialogOpen(true)}
              className="h-[26px] px-2.5 rounded-[5px] bg-[var(--tv-bear)] hover:opacity-90 disabled:opacity-45 text-[var(--tv-on-bear)] text-[11px] font-bold flex items-center gap-1.5 cursor-pointer transition-opacity shadow-sm"
            >
              <OctagonAlert className="w-3.5 h-3.5" />
              <span>Emergency Kill Switch</span>
            </button>
          )}
        </div>
      </div>

      {/* Active Kill Switch Banner */}
      {account?.killSwitchEngaged && (
        <div
          data-testid="paper-kill-switch-banner"
          className="px-3 py-1.5 bg-[var(--tv-bear)]/15 border-b border-[var(--tv-bear)]/45 text-[var(--tv-bear)] text-[11px] font-semibold flex items-center justify-between gap-2 shrink-0"
        >
          <span className="flex items-center gap-1.5">
            <OctagonAlert className="w-3.5 h-3.5 shrink-0" />
            <span>
              EMERGENCY KILL SWITCH ENGAGED — All order submissions blocked &amp; running bots
              halted. {account.killSwitchReason ? `Reason: ${account.killSwitchReason}` : ''}
            </span>
          </span>
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() => void handleResetKillSwitch()}
            className="px-2 py-0.5 rounded-[4px] border border-[var(--tv-bear)]/50 bg-[var(--tv-bg-canvas)] text-[var(--tv-text-primary)] hover:bg-[var(--tv-bg-hover)] text-[10px] font-semibold cursor-pointer shrink-0"
          >
            Clear Kill Switch
          </button>
        </div>
      )}

      {/* Collapsible Pre-Trade Risk Controls Bar */}
      {showRiskControls && account && (
        <form
          data-testid="risk-controls-form"
          onSubmit={(e) => void handleSaveRiskLimits(e)}
          className="px-3 py-2 border-b border-[var(--tv-border)] bg-[var(--tv-bg-canvas)] flex flex-wrap items-center gap-3 shrink-0"
        >
          <span className="text-[11px] font-semibold text-[var(--tv-text-secondary)]">
            Pre-Trade Risk Guardrails:
          </span>
          <label className="flex items-center gap-1.5 text-[11px] text-[var(--tv-text-muted)]">
            <span>Max Position %</span>
            <input
              type="number"
              step="0.5"
              min="0.1"
              max="1000"
              data-testid="risk-max-position-input"
              value={maxPosPctInput}
              onChange={(e) => setMaxPosPctInput(e.target.value)}
              className="w-[62px] h-[25px] px-1.5 rounded-[4px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] font-mono tabular-nums text-[11px] text-[var(--tv-text-primary)]"
            />
          </label>
          <label className="flex items-center gap-1.5 text-[11px] text-[var(--tv-text-muted)]">
            <span>Max Daily Drawdown %</span>
            <input
              type="number"
              step="0.5"
              min="0.1"
              max="100"
              data-testid="risk-max-drawdown-input"
              value={maxDailyDdInput}
              onChange={(e) => setMaxDailyDdInput(e.target.value)}
              className="w-[62px] h-[25px] px-1.5 rounded-[4px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] font-mono tabular-nums text-[11px] text-[var(--tv-text-primary)]"
            />
          </label>
          <label className="flex items-center gap-1.5 text-[11px] text-[var(--tv-text-muted)]">
            <span>Max Leverage ×</span>
            <input
              type="number"
              step="0.5"
              min="0.1"
              max="50"
              data-testid="risk-max-leverage-input"
              value={maxLeverageInput}
              onChange={(e) => setMaxLeverageInput(e.target.value)}
              className="w-[56px] h-[25px] px-1.5 rounded-[4px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] font-mono tabular-nums text-[11px] text-[var(--tv-text-primary)]"
            />
          </label>
          <button
            type="submit"
            disabled={busyAction !== null}
            className="h-[25px] px-3 rounded-[5px] bg-[var(--tv-cta-bg)] hover:bg-[var(--tv-cta-hover)] text-[var(--tv-cta-text)] text-[11px] font-semibold cursor-pointer disabled:opacity-45"
          >
            Save Risk Limits
          </button>
        </form>
      )}

      {errorMsg && (
        <div
          role="alert"
          className="px-3 py-1.5 bg-[var(--tv-bear)]/10 border-b border-[var(--tv-bear)]/35 text-[var(--tv-bear)] text-[11px] flex items-center justify-between gap-2 shrink-0"
        >
          <span>{errorMsg}</span>
          <button type="button" onClick={() => setErrorMsg(null)} className="cursor-pointer">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {statusMsg && !errorMsg && (
        <div className="px-3 py-1.5 bg-[var(--tv-bull)]/10 border-b border-[var(--tv-bull)]/35 text-[var(--tv-bull)] text-[11px] flex items-center justify-between gap-2 shrink-0">
          <span>{statusMsg}</span>
          <button type="button" onClick={() => setStatusMsg(null)} className="cursor-pointer">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Main Split: Left Order Ticket | Right OMS Tables Sub-Tabs */}
      <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 overflow-hidden">
        {/* Left: Institutional Order Ticket */}
        <form
          data-testid="execution-order-ticket"
          onSubmit={(e) => void handleOrderTicketSubmit(e)}
          className="lg:col-span-4 border-r border-[var(--tv-border)] bg-[var(--tv-bg-canvas)] p-2.5 flex flex-col gap-2 overflow-y-auto min-h-0"
        >
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5">
              <span className="font-mono font-bold text-[12.5px] text-[var(--tv-text-primary)]">
                {symbol}
              </span>
              <span className="text-[10.5px] font-mono tabular-nums text-[var(--tv-text-muted)]">
                {liveMarkPrice ? `Mark ${fmtNum(liveMarkPrice, liveMarkPrice < 10 ? 4 : 2)}` : 'No Live Mark'}
              </span>
            </div>
            <span className="text-[10px] font-mono text-[var(--tv-text-muted)]">
              Max {account?.maxPositionPct ?? 25}% · {account?.maxLeverage ?? 2}×
            </span>
          </div>

          {/* Side Toggle */}
          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              data-testid="ticket-side-buy"
              onClick={() => setSide('buy')}
              className={`h-[28px] rounded-[5px] border text-[11.5px] font-semibold cursor-pointer transition-colors ${
                side === 'buy'
                  ? 'border-[var(--tv-bull)] bg-[var(--tv-bull)] text-[var(--tv-on-bull)]'
                  : 'border-[var(--tv-border)] bg-[var(--tv-bg-elevated)] text-[var(--tv-text-secondary)] hover:text-[var(--tv-bull)]'
              }`}
            >
              Buy / Long
            </button>
            <button
              type="button"
              data-testid="ticket-side-sell"
              onClick={() => setSide('sell')}
              className={`h-[28px] rounded-[5px] border text-[11.5px] font-semibold cursor-pointer transition-colors ${
                side === 'sell'
                  ? 'border-[var(--tv-bear)] bg-[var(--tv-bear)] text-[var(--tv-on-bear)]'
                  : 'border-[var(--tv-border)] bg-[var(--tv-bg-elevated)] text-[var(--tv-text-secondary)] hover:text-[var(--tv-bear)]'
              }`}
            >
              Sell / Short
            </button>
          </div>

          {/* Order Type + Quantity */}
          <div className="grid grid-cols-2 gap-2">
            <label className="flex flex-col gap-1 text-[10.5px] text-[var(--tv-text-muted)]">
              <span>Order Type</span>
              <select
                data-testid="ticket-order-type"
                value={orderType}
                onChange={(e) => setOrderType(e.target.value as OrderType)}
                className="h-[28px] px-2 rounded-[5px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[11.5px] text-[var(--tv-text-primary)] focus:outline-none focus:border-[var(--tv-accent)]"
              >
                <option value="market">Market</option>
                <option value="limit">Limit</option>
                <option value="stop">Stop</option>
                <option value="stop_limit">Stop-Limit</option>
              </select>
            </label>

            <label className="flex flex-col gap-1 text-[10.5px] text-[var(--tv-text-muted)]">
              <span>Quantity</span>
              <input
                type="number"
                step="any"
                min="0"
                data-testid="ticket-qty-input"
                value={qtyInput}
                onChange={(e) => setQtyInput(e.target.value)}
                className="h-[28px] px-2 rounded-[5px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] font-mono tabular-nums text-[11.5px] text-[var(--tv-text-primary)] focus:outline-none focus:border-[var(--tv-accent)]"
              />
            </label>
          </div>

          {/* Conditional Limit / Stop Prices */}
          {(orderType === 'limit' || orderType === 'stop' || orderType === 'stop_limit') && (
            <div className="grid grid-cols-2 gap-2">
              {(orderType === 'limit' || orderType === 'stop_limit') && (
                <label className="flex flex-col gap-1 text-[10.5px] text-[var(--tv-text-muted)]">
                  <span>Limit Price</span>
                  <input
                    type="number"
                    step="any"
                    data-testid="ticket-limit-price-input"
                    value={limitPriceInput}
                    onChange={(e) => setLimitPriceInput(e.target.value)}
                    placeholder="Limit price"
                    className="h-[28px] px-2 rounded-[5px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] font-mono tabular-nums text-[11.5px] text-[var(--tv-text-primary)] focus:outline-none focus:border-[var(--tv-accent)]"
                  />
                </label>
              )}
              {(orderType === 'stop' || orderType === 'stop_limit') && (
                <label className="flex flex-col gap-1 text-[10.5px] text-[var(--tv-text-muted)]">
                  <span>Stop Price</span>
                  <input
                    type="number"
                    step="any"
                    data-testid="ticket-stop-price-input"
                    value={stopPriceInput}
                    onChange={(e) => setStopPriceInput(e.target.value)}
                    placeholder="Stop trigger"
                    className="h-[28px] px-2 rounded-[5px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] font-mono tabular-nums text-[11.5px] text-[var(--tv-text-primary)] focus:outline-none focus:border-[var(--tv-accent)]"
                  />
                </label>
              )}
            </div>
          )}

          {/* Optional Bracket SL / TP */}
          <div className="grid grid-cols-2 gap-2">
            <label className="flex flex-col gap-1 text-[10.5px] text-[var(--tv-text-muted)]">
              <span>Bracket Stop Loss</span>
              <input
                type="number"
                step="any"
                data-testid="ticket-sl-input"
                value={stopLossInput}
                onChange={(e) => setStopLossInput(e.target.value)}
                placeholder="Optional SL price"
                className="h-[26px] px-2 rounded-[5px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] font-mono tabular-nums text-[11px] text-[var(--tv-text-primary)] placeholder:font-sans placeholder:text-[var(--tv-text-muted)] focus:outline-none focus:border-[var(--tv-accent)]"
              />
            </label>
            <label className="flex flex-col gap-1 text-[10.5px] text-[var(--tv-text-muted)]">
              <span>Bracket Take Profit</span>
              <input
                type="number"
                step="any"
                data-testid="ticket-tp-input"
                value={takeProfitInput}
                onChange={(e) => setTakeProfitInput(e.target.value)}
                placeholder="Optional TP price"
                className="h-[26px] px-2 rounded-[5px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] font-mono tabular-nums text-[11px] text-[var(--tv-text-primary)] placeholder:font-sans placeholder:text-[var(--tv-text-muted)] focus:outline-none focus:border-[var(--tv-accent)]"
              />
            </label>
          </div>

          {/* Auto-Generated Idempotency Key */}
          <div className="flex items-center gap-1.5 text-[10px] text-[var(--tv-text-muted)]">
            <span className="shrink-0">Idempotency:</span>
            <input
              type="text"
              data-testid="ticket-idempotency-input"
              value={idempotencyKey}
              onChange={(e) => setIdempotencyKey(e.target.value)}
              className="flex-1 min-w-0 h-[22px] px-1.5 rounded-[4px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] font-mono text-[10px] text-[var(--tv-text-secondary)]"
            />
            <button
              type="button"
              title="Regenerate idempotency key"
              onClick={() => setIdempotencyKey(generateIdempotencyKey(symbol))}
              className="h-[22px] px-1.5 rounded-[4px] border border-[var(--tv-border)] bg-[var(--tv-bg-elevated)] hover:bg-[var(--tv-bg-hover)] text-[var(--tv-text-secondary)] cursor-pointer"
            >
              New
            </button>
          </div>

          <button
            type="submit"
            data-testid="ticket-submit-btn"
            disabled={busyAction !== null || Boolean(account?.killSwitchEngaged)}
            className={`h-[30px] rounded-[6px] font-semibold text-[11.5px] transition-opacity cursor-pointer disabled:opacity-45 ${
              side === 'buy' ? 'bg-[var(--tv-bull)] text-[var(--tv-on-bull)] hover:opacity-90' : 'bg-[var(--tv-bear)] text-[var(--tv-on-bear)] hover:opacity-90'
            }`}
          >
            {isLiveMode ? 'Review & Confirm Live ' : 'Submit Paper '}
            {side.toUpperCase()} {orderType.replace('_', '-').toUpperCase()}
          </button>

          {loadedStrategy && (
            <div className="mt-auto pt-2 border-t border-[var(--tv-border)] flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[10.5px] font-semibold truncate text-[var(--tv-text-primary)]">
                  {loadedStrategy.spec.name}
                </div>
                <div className="text-[10px] font-mono text-[var(--tv-text-muted)]">
                  {loadedStrategy.spec.symbol} · {loadedStrategy.spec.timeframe}
                </div>
              </div>
              <button
                type="button"
                disabled={busyAction !== null || Boolean(account?.killSwitchEngaged)}
                onClick={() => void handleDeployLoadedBot()}
                className="h-[25px] px-2.5 rounded-[5px] bg-[var(--tv-cta-bg)] hover:bg-[var(--tv-cta-hover)] disabled:opacity-45 text-[var(--tv-cta-text)] text-[10.5px] font-semibold flex items-center gap-1 cursor-pointer shrink-0"
              >
                <Bot className="w-3 h-3" />
                <span>Deploy 24/7 Bot</span>
              </button>
            </div>
          )}
        </form>

        {/* Right: Sub-Tabs for Positions, Open Orders, Fills, Double-Entry Ledger, Audit Log & Bots */}
        <div className="lg:col-span-8 flex flex-col min-h-0 overflow-hidden bg-[var(--tv-bg-panel)]">
          <div className="px-2.5 py-1.5 border-b border-[var(--tv-border)] flex items-center justify-between gap-2 shrink-0 overflow-x-auto no-scrollbar">
            <div className="flex items-center gap-1">
              {(
                [
                  ['positions', `Positions (${snapshot?.positions.length ?? 0})`],
                  ['open_orders', `Open Orders (${openOrders.length})`],
                  ['fills', `Fills (${snapshot?.fills.length ?? 0})`],
                  ['ledger', `Double-Entry Ledger (${snapshot?.ledger.length ?? 0})`],
                  ['audit', `Audit Log (${snapshot?.auditLogs.length ?? 0})`],
                  ['bots', `24/7 Bots (${snapshot?.bots.length ?? 0})`],
                ] as const
              ).map(([tabKey, label]) => (
                <button
                  key={tabKey}
                  type="button"
                  data-testid={`desk-tab-${tabKey}`}
                  onClick={() => setActiveTab(tabKey)}
                  className={`h-[24px] px-2.5 rounded-[4px] text-[11px] font-medium whitespace-nowrap cursor-pointer transition-colors ${
                    activeTab === tabKey
                      ? 'bg-[var(--tv-bg-active)] text-[var(--tv-text-primary)] border border-[var(--tv-border-strong)]'
                      : 'text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)] hover:bg-[var(--tv-bg-hover)] border border-transparent'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {workersHealth && (
              <span className="text-[10px] font-mono text-[var(--tv-text-muted)] whitespace-nowrap">
                Worker:{' '}
                <strong
                  className={
                    workersHealth.running ? 'text-[var(--tv-bull)]' : 'text-[var(--tv-text-muted)]'
                  }
                >
                  {workersHealth.running ? '24/7 LIVE' : 'STANDBY'}
                </strong>
              </span>
            )}
          </div>

          <div className="flex-1 min-h-0 overflow-auto p-2.5">
            {/* Positions Table */}
            {activeTab === 'positions' && (
              <table className="w-full text-[11px]">
                <thead className="bg-[var(--tv-bg-elevated)] text-[var(--tv-text-muted)]">
                  <tr className="border-b border-[var(--tv-border)]">
                    <th className="py-1.5 px-2 text-left">Symbol</th>
                    <th className="py-1.5 px-2 text-left">Side</th>
                    <th className="py-1.5 px-2 text-right">Qty</th>
                    <th className="py-1.5 px-2 text-right">Avg Entry</th>
                    <th className="py-1.5 px-2 text-right">Mark</th>
                    <th className="py-1.5 px-2 text-right">SL / TP</th>
                    <th className="py-1.5 px-2 text-right">Unrealized P&amp;L</th>
                    <th className="py-1.5 px-2 text-right">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {!snapshot || snapshot.positions.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="py-6 text-center text-[var(--tv-text-muted)]">
                        No open positions. Submit a paper or broker order from the ticket on the left.
                      </td>
                    </tr>
                  ) : (
                    snapshot.positions.map((pos) => (
                      <tr key={pos.id} className="border-b border-[var(--tv-border)]/50">
                        <td className="py-1.5 px-2 font-mono font-semibold">{pos.symbol}</td>
                        <td className="py-1.5 px-2 uppercase text-[10px] font-semibold">
                          <span
                            className={
                              pos.side === 'long'
                                ? 'text-[var(--tv-bull)]'
                                : 'text-[var(--tv-bear)]'
                            }
                          >
                            {pos.side}
                          </span>
                        </td>
                        <td className="py-1.5 px-2 text-right font-mono tabular-nums">
                          {fmtNum(pos.qty)}
                        </td>
                        <td className="py-1.5 px-2 text-right font-mono tabular-nums">
                          {fmtNum(pos.avgEntryPrice)}
                        </td>
                        <td className="py-1.5 px-2 text-right font-mono tabular-nums">
                          {fmtNum(pos.markPrice)}
                        </td>
                        <td className="py-1.5 px-2 text-right font-mono tabular-nums text-[10px] text-[var(--tv-text-muted)]">
                          {pos.stopLoss ? fmtNum(pos.stopLoss, 2) : '—'} /{' '}
                          {pos.takeProfit ? fmtNum(pos.takeProfit, 2) : '—'}
                        </td>
                        <td
                          className={`py-1.5 px-2 text-right font-mono tabular-nums font-semibold ${
                            pos.unrealizedPnl >= 0
                              ? 'text-[var(--tv-bull)]'
                              : 'text-[var(--tv-bear)]'
                          }`}
                        >
                          {fmtUsd(pos.unrealizedPnl)} ({pos.unrealizedPnlPct.toFixed(2)}%)
                        </td>
                        <td className="py-1.5 px-2 text-right">
                          <button
                            type="button"
                            disabled={busyAction !== null || Boolean(account?.killSwitchEngaged)}
                            onClick={() => void handleFlattenPosition(pos)}
                            className="px-2 py-0.5 rounded-[4px] bg-[var(--tv-bear)]/15 hover:bg-[var(--tv-bear)] hover:text-[var(--tv-on-bear)] text-[var(--tv-bear)] text-[10px] font-semibold cursor-pointer disabled:opacity-45 transition-colors"
                          >
                            Flatten
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            )}

            {/* Open Orders Table (with Cancel) */}
            {activeTab === 'open_orders' && (
              <table className="w-full text-[11px]">
                <thead className="bg-[var(--tv-bg-elevated)] text-[var(--tv-text-muted)]">
                  <tr className="border-b border-[var(--tv-border)]">
                    <th className="py-1.5 px-2 text-left">Symbol</th>
                    <th className="py-1.5 px-2 text-left">Side / Type</th>
                    <th className="py-1.5 px-2 text-right">Qty</th>
                    <th className="py-1.5 px-2 text-right">Limit / Stop</th>
                    <th className="py-1.5 px-2 text-left">Status</th>
                    <th className="py-1.5 px-2 text-right">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {openOrders.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-6 text-center text-[var(--tv-text-muted)]">
                        No open working orders. Limit, Stop, Stop-Limit, and Bracket legs appear here
                        and trigger 24/7 on live ticks.
                      </td>
                    </tr>
                  ) : (
                    openOrders.map((ord) => (
                      <tr key={ord.id} className="border-b border-[var(--tv-border)]/50">
                        <td className="py-1.5 px-2 font-mono font-semibold">
                          {ord.symbol}
                          {ord.bracketRole && (
                            <span className="ml-1.5 px-1 py-[1px] rounded bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[9px] uppercase text-[var(--tv-text-muted)]">
                              {ord.bracketRole}
                            </span>
                          )}
                        </td>
                        <td className="py-1.5 px-2 font-mono uppercase text-[10.5px]">
                          <span
                            className={
                              ord.side === 'buy'
                                ? 'text-[var(--tv-bull)] font-semibold'
                                : 'text-[var(--tv-bear)] font-semibold'
                            }
                          >
                            {ord.side}
                          </span>{' '}
                          <span className="text-[var(--tv-text-muted)]">{ord.orderType}</span>
                        </td>
                        <td className="py-1.5 px-2 text-right font-mono tabular-nums">
                          {fmtNum(ord.filledQty)}/{fmtNum(ord.qty)}
                        </td>
                        <td className="py-1.5 px-2 text-right font-mono tabular-nums">
                          {ord.limitPrice ? `L:${fmtNum(ord.limitPrice, 2)}` : ''}{' '}
                          {ord.stopPrice ? `S:${fmtNum(ord.stopPrice, 2)}` : ''}
                        </td>
                        <td className="py-1.5 px-2">
                          <span
                            className={`px-1.5 py-[1px] rounded-[4px] border text-[9.5px] font-mono uppercase ${orderStatusClass(ord.status)}`}
                          >
                            {ord.status}
                          </span>
                        </td>
                        <td className="py-1.5 px-2 text-right">
                          <button
                            type="button"
                            data-testid={`cancel-order-${ord.id}`}
                            disabled={busyAction !== null}
                            onClick={() => void handleCancelOrder(ord)}
                            className="px-2 py-0.5 rounded-[4px] bg-[var(--tv-bear)]/15 hover:bg-[var(--tv-bear)] hover:text-[var(--tv-on-bear)] text-[var(--tv-bear)] text-[10px] font-semibold cursor-pointer disabled:opacity-45 transition-colors"
                          >
                            Cancel
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            )}

            {/* Fills Table */}
            {activeTab === 'fills' && (
              <table className="w-full text-[11px]">
                <thead className="bg-[var(--tv-bg-elevated)] text-[var(--tv-text-muted)]">
                  <tr className="border-b border-[var(--tv-border)]">
                    <th className="py-1.5 px-2 text-left">Time (UTC)</th>
                    <th className="py-1.5 px-2 text-left">Symbol</th>
                    <th className="py-1.5 px-2 text-left">Side</th>
                    <th className="py-1.5 px-2 text-right">Qty</th>
                    <th className="py-1.5 px-2 text-right">Fill Price</th>
                    <th className="py-1.5 px-2 text-right">Spread / Slip / Comm</th>
                    <th className="py-1.5 px-2 text-right">Realized P&amp;L</th>
                  </tr>
                </thead>
                <tbody>
                  {!snapshot || snapshot.fills.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-6 text-center text-[var(--tv-text-muted)]">
                        No fills recorded yet.
                      </td>
                    </tr>
                  ) : (
                    snapshot.fills.map((f) => (
                      <tr key={f.id} className="border-b border-[var(--tv-border)]/50 font-mono">
                        <td className="py-1.5 px-2 text-[10px] text-[var(--tv-text-muted)]">
                          {f.executedAt.slice(11, 19)}
                        </td>
                        <td className="py-1.5 px-2 font-semibold">{f.symbol}</td>
                        <td
                          className={`py-1.5 px-2 uppercase text-[10px] font-semibold ${
                            f.side === 'buy' ? 'text-[var(--tv-bull)]' : 'text-[var(--tv-bear)]'
                          }`}
                        >
                          {f.side}
                        </td>
                        <td className="py-1.5 px-2 text-right tabular-nums">{fmtNum(f.qty)}</td>
                        <td className="py-1.5 px-2 text-right tabular-nums">{fmtNum(f.price)}</td>
                        <td className="py-1.5 px-2 text-right tabular-nums text-[10px] text-[var(--tv-text-muted)]">
                          {fmtUsd(f.spreadCost)} / {fmtUsd(f.slippageCost)} / {fmtUsd(f.commission)}
                        </td>
                        <td
                          className={`py-1.5 px-2 text-right tabular-nums font-semibold ${
                            f.realizedPnl >= 0 ? 'text-[var(--tv-bull)]' : 'text-[var(--tv-bear)]'
                          }`}
                        >
                          {fmtUsd(f.realizedPnl)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            )}

            {/* Double-Entry Ledger Table */}
            {activeTab === 'ledger' && (
              <table className="w-full text-[11px]">
                <thead className="bg-[var(--tv-bg-elevated)] text-[var(--tv-text-muted)]">
                  <tr className="border-b border-[var(--tv-border)]">
                    <th className="py-1.5 px-2 text-left">Time</th>
                    <th className="py-1.5 px-2 text-left">Account Code</th>
                    <th className="py-1.5 px-2 text-left">Entry Type</th>
                    <th className="py-1.5 px-2 text-right">Debit</th>
                    <th className="py-1.5 px-2 text-right">Credit</th>
                    <th className="py-1.5 px-2 text-right">Balance After</th>
                    <th className="py-1.5 px-2 text-left">Memo</th>
                  </tr>
                </thead>
                <tbody>
                  {!snapshot || snapshot.ledger.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-6 text-center text-[var(--tv-text-muted)]">
                        No double-entry ledger rows recorded yet.
                      </td>
                    </tr>
                  ) : (
                    snapshot.ledger.map((row) => (
                      <tr key={row.id} className="border-b border-[var(--tv-border)]/50 font-mono">
                        <td className="py-1.5 px-2 text-[10px] text-[var(--tv-text-muted)]">
                          {row.createdAt.slice(11, 19)}
                        </td>
                        <td className="py-1.5 px-2 font-semibold text-[var(--tv-text-primary)]">
                          {row.accountCode}
                        </td>
                        <td className="py-1.5 px-2 text-[10px] text-[var(--tv-text-secondary)]">
                          {row.entryType}
                        </td>
                        <td className="py-1.5 px-2 text-right tabular-nums text-[var(--tv-bull)]">
                          {row.debit > 0 ? fmtUsd(row.debit) : '—'}
                        </td>
                        <td className="py-1.5 px-2 text-right tabular-nums text-[var(--tv-bear)]">
                          {row.credit > 0 ? fmtUsd(row.credit) : '—'}
                        </td>
                        <td className="py-1.5 px-2 text-right tabular-nums">
                          {fmtUsd(row.balanceAfter)}
                        </td>
                        <td className="py-1.5 px-2 font-sans text-[10.5px] text-[var(--tv-text-muted)] max-w-[200px] truncate">
                          {row.memo ?? row.txGroupId.slice(0, 8)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            )}

            {/* Immutable Audit Log Table */}
            {activeTab === 'audit' && (
              <table className="w-full text-[11px]">
                <thead className="bg-[var(--tv-bg-elevated)] text-[var(--tv-text-muted)]">
                  <tr className="border-b border-[var(--tv-border)]">
                    <th className="py-1.5 px-2 text-left">Time (UTC)</th>
                    <th className="py-1.5 px-2 text-left">Order</th>
                    <th className="py-1.5 px-2 text-left">Transition</th>
                    <th className="py-1.5 px-2 text-left">Actor</th>
                    <th className="py-1.5 px-2 text-left">Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {!snapshot || snapshot.auditLogs.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="py-6 text-center text-[var(--tv-text-muted)]">
                        Immutable order state transitions and risk audit logs appear here.
                      </td>
                    </tr>
                  ) : (
                    snapshot.auditLogs.map((log) => (
                      <tr key={log.id} className="border-b border-[var(--tv-border)]/50">
                        <td className="py-1.5 px-2 font-mono text-[10px] text-[var(--tv-text-muted)] whitespace-nowrap">
                          {log.createdAt.slice(11, 19)}
                        </td>
                        <td className="py-1.5 px-2 font-mono text-[10.5px]">
                          {log.orderId.slice(0, 8)}
                        </td>
                        <td className="py-1.5 px-2 font-mono text-[10px] whitespace-nowrap">
                          <span className="text-[var(--tv-text-muted)]">
                            {log.fromStatus ?? 'new'}
                          </span>
                          {' → '}
                          <span
                            className={`px-1.5 py-[1px] rounded border uppercase ${orderStatusClass(log.toStatus)}`}
                          >
                            {log.toStatus}
                          </span>
                        </td>
                        <td className="py-1.5 px-2 font-mono text-[10px] uppercase text-[var(--tv-accent)]">
                          {log.actor}
                        </td>
                        <td className="py-1.5 px-2 text-[11px] text-[var(--tv-text-secondary)]">
                          {log.reason ?? '—'}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            )}

            {/* 24/7 Persistent Trading Bots */}
            {activeTab === 'bots' && (
              <div className="flex flex-col gap-2">
                {!snapshot || snapshot.bots.length === 0 ? (
                  <div className="py-6 text-center text-[11px] text-[var(--tv-text-muted)]">
                    No 24/7 bots deployed yet. Backtest a strategy in Strategy Tester and click
                    &ldquo;Deploy 24/7 Bot&rdquo; to execute automatically on the server.
                  </div>
                ) : (
                  snapshot.bots.map((bot) => (
                    <div
                      key={bot.id}
                      className="px-2.5 py-2 rounded-[5px] border border-[var(--tv-border)] bg-[var(--tv-bg-elevated)] flex items-center justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-semibold truncate">{bot.name}</span>
                          <span
                            className={`px-1.5 py-[1px] rounded-[4px] border text-[9.5px] font-mono uppercase font-semibold ${botStatusClass(bot.status)}`}
                          >
                            {bot.status}
                          </span>
                        </div>
                        <div className="text-[10px] font-mono text-[var(--tv-text-muted)] mt-0.5">
                          {bot.symbol} · {bot.timeframe}
                          {bot.lastEvaluatedAt
                            ? ` · Last eval ${bot.lastEvaluatedAt.slice(11, 19)} UTC`
                            : ' · Pending first sweep'}
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        {bot.status === 'running' ? (
                          <button
                            type="button"
                            disabled={busyAction !== null}
                            onClick={() => void handleBotStatusChange(bot.id, 'paused')}
                            className="h-[24px] px-2 rounded-[4px] border border-[var(--tv-border)] bg-[var(--tv-bg-panel)] hover:bg-[var(--tv-bg-hover)] text-[10.5px] flex items-center gap-1 cursor-pointer"
                          >
                            <Pause className="w-3 h-3" />
                            <span>Pause</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={
                              busyAction !== null ||
                              Boolean(account?.killSwitchEngaged) ||
                              bot.status === 'killed'
                            }
                            onClick={() => void handleBotStatusChange(bot.id, 'running')}
                            className="h-[24px] px-2 rounded-[4px] border border-[var(--tv-bull)]/40 bg-[var(--tv-bull)]/12 text-[var(--tv-bull)] hover:bg-[var(--tv-bull)] hover:text-[var(--tv-on-bull)] disabled:opacity-40 text-[10.5px] flex items-center gap-1 cursor-pointer transition-colors"
                          >
                            <Play className="w-3 h-3" />
                            <span>Start</span>
                          </button>
                        )}
                        <button
                          type="button"
                          title="Delete bot"
                          disabled={busyAction !== null}
                          onClick={() => void handleDeleteBot(bot.id)}
                          className="h-[24px] w-[24px] rounded-[4px] border border-[var(--tv-border)] text-[var(--tv-text-muted)] hover:text-[var(--tv-bear)] hover:border-[var(--tv-bear)] flex items-center justify-center cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Mandatory Human-in-the-Loop Live Broker Confirmation Dialog */}
      {pendingLiveOrder && (
        <div
          role="dialog"
          aria-modal="true"
          data-testid="live-order-confirmation-dialog"
          className="absolute inset-0 z-30 bg-black/65 backdrop-blur-[2px] flex items-center justify-center p-4"
        >
          <div className="w-full max-w-[420px] rounded-[8px] border border-[var(--tv-bear)]/50 bg-[var(--tv-bg-elevated)] p-4 shadow-xl flex flex-col gap-3">
            <div className="flex items-center gap-2 text-[var(--tv-bear)] font-semibold text-[13px]">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>Human-in-the-Loop Live Order Confirmation</span>
            </div>
            <p className="text-[11.5px] text-[var(--tv-text-secondary)] leading-relaxed">
              You are about to submit a <strong>LIVE BROKER ORDER</strong> via{' '}
              <strong className="uppercase">{account?.brokerId}</strong>. Real capital is at risk.
              Review the exact parameters before confirming:
            </p>
            <div className="rounded-[6px] border border-[var(--tv-border)] bg-[var(--tv-bg-canvas)] p-2.5 font-mono text-[11px] grid grid-cols-2 gap-1.5">
              <span className="text-[var(--tv-text-muted)]">Symbol</span>
              <strong className="text-right">{pendingLiveOrder.symbol}</strong>
              <span className="text-[var(--tv-text-muted)]">Side / Type</span>
              <strong
                className={`text-right uppercase ${
                  pendingLiveOrder.side === 'buy'
                    ? 'text-[var(--tv-bull)]'
                    : 'text-[var(--tv-bear)]'
                }`}
              >
                {pendingLiveOrder.side} · {pendingLiveOrder.orderType}
              </strong>
              <span className="text-[var(--tv-text-muted)]">Quantity</span>
              <strong className="text-right">{pendingLiveOrder.qty}</strong>
              {pendingLiveOrder.limitPrice !== undefined && (
                <>
                  <span className="text-[var(--tv-text-muted)]">Limit Price</span>
                  <strong className="text-right">{pendingLiveOrder.limitPrice}</strong>
                </>
              )}
              {pendingLiveOrder.stopPrice !== undefined && (
                <>
                  <span className="text-[var(--tv-text-muted)]">Stop Price</span>
                  <strong className="text-right">{pendingLiveOrder.stopPrice}</strong>
                </>
              )}
              <span className="text-[var(--tv-text-muted)]">Idempotency Key</span>
              <span className="text-right truncate">{pendingLiveOrder.idempotencyKey}</span>
            </div>
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setPendingLiveOrder(null)}
                className="h-[28px] px-3 rounded-[5px] border border-[var(--tv-border)] bg-[var(--tv-bg-panel)] hover:bg-[var(--tv-bg-hover)] text-[11.5px] text-[var(--tv-text-primary)] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="confirm-live-order-btn"
                disabled={busyAction !== null}
                onClick={() => void handleConfirmLiveOrder()}
                className="h-[28px] px-3 rounded-[5px] bg-[var(--tv-bear)] hover:opacity-90 text-[var(--tv-on-bear)] text-[11.5px] font-semibold cursor-pointer disabled:opacity-45"
              >
                Confirm &amp; Route Live Order
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Emergency Kill Switch Confirmation Dialog */}
      {killDialogOpen && (
        <div
          role="dialog"
          aria-modal="true"
          data-testid="kill-switch-confirmation-dialog"
          className="absolute inset-0 z-30 bg-black/65 backdrop-blur-[2px] flex items-center justify-center p-4"
        >
          <div className="w-full max-w-[400px] rounded-[8px] border border-[var(--tv-bear)]/60 bg-[var(--tv-bg-elevated)] p-4 shadow-xl flex flex-col gap-3">
            <div className="flex items-center gap-2 text-[var(--tv-bear)] font-semibold text-[13px]">
              <OctagonAlert className="w-4 h-4 shrink-0" />
              <span>Engage Emergency Kill Switch</span>
            </div>
            <p className="text-[11.5px] text-[var(--tv-text-secondary)] leading-relaxed">
              This immediately locks all new orders, cancels every open working order, and halts all
              running 24/7 bots on this account.
            </p>
            <label className="flex flex-col gap-1 text-[11px] text-[var(--tv-text-muted)]">
              <span>Audit Reason</span>
              <input
                type="text"
                value={killReasonInput}
                onChange={(e) => setKillReasonInput(e.target.value)}
                className="h-[28px] px-2 rounded-[5px] bg-[var(--tv-bg-canvas)] border border-[var(--tv-border)] text-[11.5px] text-[var(--tv-text-primary)]"
              />
            </label>
            <label className="flex items-center gap-2 text-[11.5px] text-[var(--tv-text-primary)] cursor-pointer select-none">
              <input
                type="checkbox"
                data-testid="kill-switch-flatten-checkbox"
                checked={killFlattenPositions}
                onChange={(e) => setKillFlattenPositions(e.target.checked)}
              />
              <span>Market-flatten all open positions immediately</span>
            </label>
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setKillDialogOpen(false)}
                className="h-[28px] px-3 rounded-[5px] border border-[var(--tv-border)] bg-[var(--tv-bg-panel)] hover:bg-[var(--tv-bg-hover)] text-[11.5px] text-[var(--tv-text-primary)] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="confirm-kill-switch-btn"
                disabled={busyAction !== null}
                onClick={() => void handleEngageKillSwitch()}
                className="h-[28px] px-3 rounded-[5px] bg-[var(--tv-bear)] hover:opacity-90 text-[var(--tv-on-bear)] text-[11.5px] font-bold cursor-pointer disabled:opacity-45"
              >
                Engage Kill Switch Now
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
