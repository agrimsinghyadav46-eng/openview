import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  Bot,
  CheckCircle2,
  OctagonAlert,
  Pause,
  Play,
  Plus,
  Radio,
  RefreshCw,
  ShieldCheck,
  Skull,
  Trash2,
} from 'lucide-react';
import type {
  ExecutionAccountSnapshot,
  TradingBotDto,
  TradingBotStatus,
} from '../../../shared/executionTypes';
import type { StrategyRuleSpec, Timeframe } from '../../../shared/types';
import { apiClient, ApiError, type WorkersHealthSummary } from '../../lib/apiClient';
import { useWorkspaceStore } from '../../state/workspaceStore';

function fmtUsd(n: number | undefined | null): string {
  if (n === undefined || n === null || !Number.isFinite(n)) return '—';
  const sign = n < 0 ? '-' : '';
  return `${sign}$${Math.abs(n).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function botStatusBadgeClass(status: string): string {
  if (status === 'running') {
    return 'bg-[var(--tv-bull)]/15 text-[var(--tv-bull)] border-[var(--tv-bull)]/40';
  }
  if (status === 'paused' || status === 'stopped') {
    return 'bg-[var(--tv-warn)]/15 text-[var(--tv-warn)] border-[var(--tv-warn)]/40';
  }
  return 'bg-[var(--tv-bear)]/15 text-[var(--tv-bear)] border-[var(--tv-bear)]/40';
}

function buildDefaultMomentumSpec(symbol: string, timeframe: Timeframe): StrategyRuleSpec {
  return {
    id: `ema9-21-${symbol.toLowerCase()}-${timeframe}`,
    name: `${symbol} EMA 9/21 Momentum`,
    summary: `Zero-lookahead EMA 9/21 trend crossover on ${symbol} (${timeframe}).`,
    symbol,
    timeframe,
    direction: 'long',
    entryLong: {
      combinator: 'AND',
      conditions: [
        {
          id: 'ema9-cross-ema21',
          label: 'EMA(9) crosses above EMA(21)',
          left: { kind: 'indicator', indicator: 'ema', period: 9 },
          operator: 'crosses_above',
          right: { kind: 'indicator', indicator: 'ema', period: 21 },
        },
      ],
    },
    exitLong: {
      combinator: 'AND',
      conditions: [
        {
          id: 'ema9-cross-below-ema21',
          label: 'EMA(9) crosses below EMA(21)',
          left: { kind: 'indicator', indicator: 'ema', period: 9 },
          operator: 'crosses_below',
          right: { kind: 'indicator', indicator: 'ema', period: 21 },
        },
      ],
    },
    execution: {
      initialCapital: 100_000,
      commissionPct: 0.05,
      slippageBps: 2,
      orderSizeType: 'percent_of_equity',
      orderSizeValue: 10,
      processOnClose: true,
      allowShort: false,
    },
    risk: {
      stopLossPct: 2,
      takeProfitPct: 5,
      riskPerTradePct: 1,
      maxDailyLossPct: 5,
      maxPositionPct: 20,
      pyramiding: 1,
    },
    strictRulesNote: 'Evaluated strictly on closed persisted OHLCV bars (zero lookahead).',
  };
}

export function AutoPaperTraderDrawer() {
  const symbol = useWorkspaceStore((s) => s.symbol);
  const timeframe = useWorkspaceStore((s) => s.timeframe);
  const loadedStrategy = useWorkspaceStore((s) => s.loadedStrategy);
  const setActiveBottomTab = useWorkspaceStore((s) => s.setActiveBottomTab);

  const [snapshot, setSnapshot] = useState<ExecutionAccountSnapshot | null>(null);
  const [bots, setBots] = useState<TradingBotDto[]>([]);
  const [workersHealth, setWorkersHealth] = useState<WorkersHealthSummary | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);

  // Create Bot Form State
  const [botName, setBotName] = useState('');
  const [botSymbol, setBotSymbol] = useState(symbol);
  const [botTimeframe, setBotTimeframe] = useState<Timeframe>(timeframe);
  const [botNotional, setBotNotional] = useState('5000');

  useEffect(() => {
    setBotSymbol(symbol);
    setBotTimeframe(timeframe);
  }, [symbol, timeframe]);

  const refreshState = useCallback(async () => {
    try {
      const [acctRes, botsRes, workerRes] = await Promise.all([
        apiClient.getExecutionAccount({ limit: 80 }),
        apiClient.listExecutionBots(),
        apiClient.getWorkersStatus().catch(() => null),
      ]);
      if (acctRes.ok) setSnapshot(acctRes);
      if (botsRes.ok) setBots(botsRes.bots);
      if (workerRes?.ok) setWorkersHealth(workerRes.workers);
    } catch (err) {
      setErrorMsg(
        err instanceof ApiError ? err.message : 'Unable to load persistent trading bots.',
      );
    }
  }, []);

  useEffect(() => {
    void refreshState();
  }, [refreshState]);

  const handleCreateBot = async (e: FormEvent) => {
    e.preventDefault();
    if (snapshot?.account.killSwitchEngaged) {
      setErrorMsg('Cannot create or start a bot while the Emergency Kill Switch is engaged.');
      return;
    }

    const sym = botSymbol.trim().toUpperCase() || symbol;
    const spec: StrategyRuleSpec =
      loadedStrategy?.spec ?? buildDefaultMomentumSpec(sym, botTimeframe);
    const name =
      botName.trim() ||
      (loadedStrategy ? `${loadedStrategy.spec.name} (${sym})` : `${sym} 24/7 Server Bot`);

    setBusyAction('create-bot');
    setErrorMsg(null);
    setStatusNote(null);
    try {
      const res = await apiClient.createExecutionBot({
        accountId: snapshot?.account.id,
        name,
        symbol: sym,
        timeframe: botTimeframe,
        status: 'running',
        config: {
          notionalUsd: Math.max(50, Number(botNotional) || 5000),
          spec,
          ...(loadedStrategy?.masterPrompt
            ? { masterPrompt: loadedStrategy.masterPrompt }
            : {}),
        },
      });
      if (res.ok) {
        setBotName('');
        setStatusNote(`Bot "${res.bot.name}" persisted & started on 24/7 server worker.`);
        await refreshState();
      }
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : 'Failed to create persistent bot.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleUpdateBotStatus = async (botId: string, nextStatus: TradingBotStatus) => {
    setBusyAction(`status-${botId}-${nextStatus}`);
    setErrorMsg(null);
    setStatusNote(null);
    try {
      await apiClient.updateExecutionBot(botId, { status: nextStatus });
      setStatusNote(`Bot status updated to ${nextStatus.toUpperCase()}.`);
      await refreshState();
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : 'Failed to update bot status.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteBot = async (botId: string) => {
    setBusyAction(`del-${botId}`);
    setErrorMsg(null);
    try {
      await apiClient.deleteExecutionBot(botId);
      await refreshState();
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : 'Failed to delete bot.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleKillSwitchToggle = async (engage: boolean) => {
    setBusyAction('kill-switch');
    setErrorMsg(null);
    try {
      await apiClient.triggerExecutionKillSwitch({
        accountId: snapshot?.account.id,
        engage,
        reason: engage ? 'Kill Switch triggered from 24/7 Auto Paper Trader' : undefined,
        flattenPositions: engage,
      });
      setStatusNote(
        engage
          ? 'Kill Switch engaged: all running bots killed and open orders cancelled.'
          : 'Kill Switch reset.',
      );
      await refreshState();
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : 'Kill switch update failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const account = snapshot?.account ?? null;
  const workerRunning = workersHealth?.forwardTestWorker.running ?? false;

  return (
    <div
      data-testid="auto-paper-trader-drawer"
      className="h-full flex flex-col min-h-0 bg-[var(--tv-bg-panel)] text-[12px] text-[var(--tv-text-primary)] overflow-hidden"
    >
      {/* Top 24/7 Worker & Account Strip */}
      <div className="px-3 py-2 border-b border-[var(--tv-border)] bg-[var(--tv-bg-elevated)]/60 flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex flex-wrap items-center gap-3">
          <span
            data-testid="paper-only-badge"
            className="px-2 py-0.5 rounded-[5px] bg-[var(--tv-bull)]/15 border border-[var(--tv-bull)]/40 text-[var(--tv-bull)] text-[10.5px] font-semibold tracking-wide flex items-center gap-1"
          >
            <ShieldCheck className="w-3 h-3" />
            <span>PERSISTENT 24/7 BOT RUNNER</span>
          </span>

          <span
            data-testid="paper-daemon-badge"
            className={`px-2 py-0.5 rounded-[5px] border text-[10px] font-mono font-semibold flex items-center gap-1 ${
              workerRunning
                ? 'bg-[var(--tv-bull)]/12 border-[var(--tv-bull)]/40 text-[var(--tv-bull)]'
                : 'bg-[var(--tv-bg-panel)] border-[var(--tv-border)] text-[var(--tv-text-muted)]'
            }`}
          >
            <Radio className="w-3 h-3" />
            <span>
              {workerRunning
                ? `SERVER WORKER LIVE · ${workersHealth?.forwardTestWorker.botSweepsCompleted ?? 0} SWEEPS`
                : 'SERVER WORKER STANDBY'}
            </span>
          </span>

          {account && (
            <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono tabular-nums">
              <span>
                <span className="text-[var(--tv-text-muted)] font-sans">Equity:</span>{' '}
                <strong>{fmtUsd(account.equity)}</strong>
              </span>
              <span>
                <span className="text-[var(--tv-text-muted)] font-sans">Cash:</span>{' '}
                <strong>{fmtUsd(account.cashBalance)}</strong>
              </span>
              <span>
                <span className="text-[var(--tv-text-muted)] font-sans">Realized:</span>{' '}
                <strong
                  className={
                    account.realizedPnl >= 0 ? 'text-[var(--tv-bull)]' : 'text-[var(--tv-bear)]'
                  }
                >
                  {fmtUsd(account.realizedPnl)}
                </strong>
              </span>
            </div>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => setActiveBottomTab('backtester')}
            className="h-[26px] px-2 rounded-[5px] border border-[var(--tv-border)] bg-[var(--tv-bg-panel)] hover:bg-[var(--tv-bg-hover)] text-[11px] text-[var(--tv-text-secondary)] cursor-pointer"
          >
            Strategy Tester
          </button>
          <button
            type="button"
            onClick={() => void refreshState()}
            title="Refresh bots & worker health"
            className="h-[26px] w-[26px] rounded-[5px] border border-[var(--tv-border)] bg-[var(--tv-bg-panel)] hover:bg-[var(--tv-bg-hover)] text-[var(--tv-text-secondary)] flex items-center justify-center cursor-pointer"
          >
            <RefreshCw className="w-3 h-3" />
          </button>

          {account?.killSwitchEngaged ? (
            <button
              type="button"
              data-testid="bot-reset-kill-switch-btn"
              disabled={busyAction !== null}
              onClick={() => void handleKillSwitchToggle(false)}
              className="h-[26px] px-2.5 rounded-[5px] border border-[var(--tv-bull)]/50 bg-[var(--tv-bull)]/15 hover:bg-[var(--tv-bull)] hover:text-[var(--tv-on-bull)] text-[var(--tv-bull)] text-[11px] font-semibold flex items-center gap-1 cursor-pointer transition-colors"
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
              <span>Clear Kill Switch</span>
            </button>
          ) : (
            <button
              type="button"
              data-testid="paper-kill-switch-btn"
              disabled={busyAction !== null}
              onClick={() => void handleKillSwitchToggle(true)}
              className="h-[26px] px-2.5 rounded-[5px] bg-[var(--tv-bear)] hover:opacity-90 disabled:opacity-50 text-[var(--tv-on-bear)] text-[11px] font-bold flex items-center gap-1 cursor-pointer"
            >
              <OctagonAlert className="w-3.5 h-3.5" />
              <span>Kill Switch</span>
            </button>
          )}
        </div>
      </div>

      {account?.killSwitchEngaged && (
        <div
          data-testid="paper-kill-switch-banner"
          className="px-3 py-1.5 bg-[var(--tv-bear)]/15 border-b border-[var(--tv-bear)]/45 text-[var(--tv-bear)] text-[11px] font-semibold flex items-center justify-between shrink-0"
        >
          <span>
            KILL SWITCH ENGAGED — Server ForwardTestWorker skips all bot evaluations until cleared.{' '}
            {account.killSwitchReason ? `(${account.killSwitchReason})` : ''}
          </span>
        </div>
      )}

      {errorMsg && (
        <div className="px-3 py-1.5 bg-[var(--tv-bear)]/10 border-b border-[var(--tv-bear)]/35 text-[var(--tv-bear)] text-[11px] shrink-0">
          {errorMsg}
        </div>
      )}
      {statusNote && !errorMsg && (
        <div className="px-3 py-1.5 bg-[var(--tv-bull)]/10 border-b border-[var(--tv-bull)]/35 text-[var(--tv-bull)] text-[11px] shrink-0">
          {statusNote}
        </div>
      )}

      {/* Main Split: Create & Manage Persistent Bots | Open Positions + Execution Audit */}
      <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 overflow-hidden">
        <div className="lg:col-span-7 border-r border-[var(--tv-border)] flex flex-col min-h-0 overflow-y-auto p-2.5 gap-2.5">
          {/* Create Persistent 24/7 Bot Form */}
          <form
            data-testid="create-execution-bot-form"
            onSubmit={(e) => void handleCreateBot(e)}
            className="p-2.5 rounded-[6px] border border-[var(--tv-border)] bg-[var(--tv-bg-canvas)] flex flex-wrap items-center gap-2"
          >
            <input
              type="text"
              value={botName}
              onChange={(e) => setBotName(e.target.value)}
              placeholder={
                loadedStrategy
                  ? `Bot name (uses "${loadedStrategy.spec.name}")`
                  : `Bot name (default: ${botSymbol} 24/7 Server Bot)`
              }
              className="flex-1 min-w-[160px] h-[26px] px-2 rounded-[5px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[11px] text-[var(--tv-text-primary)] placeholder:text-[var(--tv-text-muted)] focus:outline-none focus:border-[var(--tv-accent)]"
            />
            <input
              type="text"
              value={botSymbol}
              onChange={(e) => setBotSymbol(e.target.value.toUpperCase())}
              aria-label="Bot symbol"
              className="w-[84px] h-[26px] px-2 rounded-[5px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] font-mono text-[11px] text-[var(--tv-text-primary)]"
            />
            <select
              value={botTimeframe}
              onChange={(e) => setBotTimeframe(e.target.value as Timeframe)}
              aria-label="Bot timeframe"
              className="h-[26px] px-1.5 rounded-[5px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] font-mono text-[11px] text-[var(--tv-text-primary)]"
            >
              {(['1m', '5m', '15m', '1h', '4h', '1D'] as const).map((tf) => (
                <option key={tf} value={tf}>
                  {tf}
                </option>
              ))}
            </select>
            <input
              type="number"
              min="50"
              value={botNotional}
              onChange={(e) => setBotNotional(e.target.value)}
              title="Target order notional USD"
              aria-label="Order notional USD"
              className="w-[74px] h-[26px] px-2 rounded-[5px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] font-mono tabular-nums text-[11px] text-[var(--tv-text-primary)]"
            />
            <button
              type="submit"
              data-testid="create-bot-submit-btn"
              disabled={busyAction !== null || Boolean(account?.killSwitchEngaged)}
              className="h-[26px] px-3 rounded-[5px] bg-[var(--tv-cta-bg)] hover:bg-[var(--tv-cta-hover)] disabled:opacity-45 text-[var(--tv-cta-text)] text-[11px] font-semibold flex items-center gap-1 cursor-pointer"
            >
              <Plus className="w-3 h-3" />
              <span>Deploy 24/7 Bot</span>
            </button>
          </form>

          {/* Persistent Bots List */}
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between text-[11px] font-semibold text-[var(--tv-text-secondary)] uppercase tracking-wide">
              <span className="flex items-center gap-1.5">
                <Bot className="w-3.5 h-3.5 text-[var(--tv-accent)]" />
                <span>PostgreSQL Persisted Bots ({bots.length})</span>
              </span>
              <span className="font-mono text-[10px] text-[var(--tv-text-muted)]">
                {bots.filter((b) => b.status === 'running').length} running
              </span>
            </div>

            {bots.length === 0 ? (
              <div className="p-4 rounded-[6px] border border-dashed border-[var(--tv-border)] text-[11px] text-[var(--tv-text-muted)] text-center">
                No persistent bots configured. Deploy a bot above to run deterministic strategy
                sweeps 24/7 on persisted OHLCV bars independently of open browser tabs.
              </div>
            ) : (
              bots.map((bot) => {
                const lastDecision =
                  typeof bot.config?.lastDecision === 'string'
                    ? bot.config.lastDecision
                    : undefined;
                return (
                  <div
                    key={bot.id}
                    data-testid={`execution-bot-card-${bot.id}`}
                    className="p-2.5 rounded-[6px] border border-[var(--tv-border)] bg-[var(--tv-bg-elevated)] flex items-center justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="font-semibold truncate text-[var(--tv-text-primary)]">
                          {bot.name}
                        </span>
                        <span
                          className={`px-1.5 py-[1px] rounded-[4px] border text-[9.5px] font-mono uppercase font-bold ${botStatusBadgeClass(bot.status)}`}
                        >
                          {bot.status}
                        </span>
                      </div>
                      <div className="text-[10px] text-[var(--tv-text-muted)] font-mono mt-0.5">
                        {bot.symbol} · {bot.timeframe}
                        {lastDecision ? ` · Last: ${lastDecision}` : ''}
                        {bot.lastEvaluatedAt
                          ? ` · Eval ${bot.lastEvaluatedAt.slice(11, 19)} UTC`
                          : ' · Awaiting sweep'}
                      </div>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      {bot.status === 'running' ? (
                        <button
                          type="button"
                          disabled={busyAction !== null}
                          onClick={() => void handleUpdateBotStatus(bot.id, 'paused')}
                          className="h-[24px] px-2 rounded-[4px] border border-[var(--tv-border)] bg-[var(--tv-bg-panel)] hover:bg-[var(--tv-bg-hover)] text-[10px] flex items-center gap-1 cursor-pointer"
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
                          onClick={() => void handleUpdateBotStatus(bot.id, 'running')}
                          className="h-[24px] px-2 rounded-[4px] border border-[var(--tv-bull)]/40 bg-[var(--tv-bull)]/12 text-[var(--tv-bull)] hover:bg-[var(--tv-bull)] hover:text-[var(--tv-on-bull)] disabled:opacity-40 text-[10px] font-semibold flex items-center gap-1 cursor-pointer transition-colors"
                        >
                          <Play className="w-3 h-3" />
                          <span>Start</span>
                        </button>
                      )}

                      {bot.status !== 'killed' && (
                        <button
                          type="button"
                          title="Kill bot permanently"
                          disabled={busyAction !== null}
                          onClick={() => void handleUpdateBotStatus(bot.id, 'killed')}
                          className="h-[24px] px-2 rounded-[4px] border border-[var(--tv-bear)]/40 bg-[var(--tv-bear)]/12 text-[var(--tv-bear)] hover:bg-[var(--tv-bear)] hover:text-[var(--tv-on-bear)] text-[10px] font-semibold flex items-center gap-1 cursor-pointer transition-colors"
                        >
                          <Skull className="w-3 h-3" />
                          <span>Kill</span>
                        </button>
                      )}

                      <button
                        type="button"
                        aria-label={`Delete bot ${bot.name}`}
                        disabled={busyAction !== null}
                        onClick={() => void handleDeleteBot(bot.id)}
                        className="h-[24px] w-[24px] rounded-[4px] border border-[var(--tv-border)] hover:border-[var(--tv-bear)] hover:text-[var(--tv-bear)] text-[var(--tv-text-muted)] flex items-center justify-center cursor-pointer"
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

        {/* Right Column: Open Positions & Recent Execution Audit Trail */}
        <div className="lg:col-span-5 flex flex-col min-h-0 overflow-y-auto p-2.5 gap-2">
          <div className="text-[11px] font-semibold text-[var(--tv-text-secondary)] uppercase tracking-wide">
            Immutable Bot &amp; Execution Audit Trail ({snapshot?.auditLogs.length ?? 0})
          </div>
          {!snapshot || snapshot.auditLogs.length === 0 ? (
            <div className="p-4 rounded-[6px] border border-dashed border-[var(--tv-border)] text-[11px] text-[var(--tv-text-muted)] text-center">
              Worker-submitted orders, fills, risk rejections, and Kill Switch actions stream here.
            </div>
          ) : (
            <div className="flex flex-col gap-1.5">
              {snapshot.auditLogs.slice(0, 30).map((log) => (
                <div
                  key={log.id}
                  className="px-2.5 py-1.5 rounded-[5px] border border-[var(--tv-border)] bg-[var(--tv-bg-elevated)] flex flex-col gap-0.5"
                >
                  <div className="flex items-center justify-between gap-2 font-mono text-[10.5px]">
                    <span className="flex items-center gap-1.5">
                      <span className="uppercase font-semibold text-[var(--tv-accent)]">
                        [{log.actor}]
                      </span>
                      <span className="text-[var(--tv-text-muted)]">
                        {log.fromStatus ?? 'new'} →
                      </span>
                      <span
                        className={
                          log.toStatus === 'filled'
                            ? 'text-[var(--tv-bull)] font-semibold uppercase'
                            : log.toStatus === 'rejected' || log.toStatus === 'cancelled'
                              ? 'text-[var(--tv-bear)] font-semibold uppercase'
                              : 'text-[var(--tv-text-primary)] uppercase'
                        }
                      >
                        {log.toStatus}
                      </span>
                    </span>
                    <span className="text-[10px] text-[var(--tv-text-muted)]">
                      {log.createdAt.slice(11, 19)} UTC
                    </span>
                  </div>
                  {log.reason && (
                    <div className="text-[10.5px] text-[var(--tv-text-secondary)]">
                      {log.reason}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
