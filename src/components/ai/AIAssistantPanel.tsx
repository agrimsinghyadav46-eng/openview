import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import {
  AlertTriangle,
  ArrowRight,
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Compass,
  Crosshair,
  FlaskConical,
  History,
  KeyRound,
  Loader2,
  PlayCircle,
  Plus,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Square,
  Trash2,
  Wand2,
  X,
  XCircle,
} from 'lucide-react';
import type {
  AgentFailoverRecord,
  AgentQuotaSummary,
  AgentSessionSummary,
  PendingAgentAction,
  PendingAgentActionKind,
} from '../../../shared/agentTypes';
import type {
  AIChartAction,
  AgentChatTurn,
  AgentProviderId,
  AgentToolStep,
  ChartContextPayload,
} from '../../../shared/types';
import { ApiError, apiClient } from '../../lib/apiClient';
import { runLocalCopilotCommand } from '../../lib/localCopilotEngine';
import { computeClusteredSupportResistance } from '../../lib/technicalOverlays';
import { useWorkspaceStore } from '../../state/workspaceStore';

type ThinkingDepth = 'LOW' | 'MEDIUM' | 'HIGH';

interface AgentMessageMeta {
  steps?: AgentToolStep[];
  durationMs?: number;
  failovers?: AgentFailoverRecord[];
  pendingActionIds?: string[];
  tokensIn?: number;
  tokensOut?: number;
  estimatedCostUsd?: number;
}

const PROVIDER_OPTIONS: ReadonlyArray<{ id: AgentProviderId; label: string }> = [
  { id: 'gemini', label: 'Gemini' },
  { id: 'claude', label: 'Claude' },
  { id: 'openai', label: 'ChatGPT' },
  { id: 'groq', label: 'Groq' },
  { id: 'opencode', label: 'OpenCode' },
];

const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  gemini: 'Gemini',
  claude: 'Claude',
  openai: 'ChatGPT',
  groq: 'Groq',
  opencode: 'OpenCode',
};

function formatProviderName(id: string): string {
  return PROVIDER_DISPLAY_NAMES[id.toLowerCase()] ?? id.toUpperCase();
}

function formatTokenCount(count: number): string {
  if (!Number.isFinite(count) || count < 0) return '0';
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`;
  if (count >= 10_000) return `${(count / 1_000).toFixed(1)}k`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(2)}k`;
  return String(Math.round(count));
}

function formatCostUsd(cost: number): string {
  if (!Number.isFinite(cost) || cost <= 0) return '$0.00';
  if (cost < 0.01) return `$${cost.toFixed(4)}`;
  return `$${cost.toFixed(3)}`;
}

function formatActionKindLabel(kind: PendingAgentActionKind): string {
  switch (kind) {
    case 'order_submit':
      return 'Order Proposal';
    case 'order_cancel':
      return 'Cancel Order';
    case 'bot_deploy':
      return 'Bot Deployment';
    default:
      return 'Action Proposal';
  }
}

function formatRelativeTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return 'just now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function renderInlineFormatting(line: string): ReactNode[] {
  const tokens = line.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return tokens.map((tok, i) => {
    if (tok.startsWith('**') && tok.endsWith('**') && tok.length > 4) {
      return (
        <strong key={i} className="font-semibold text-[var(--tv-text-primary)]">
          {tok.slice(2, -2)}
        </strong>
      );
    }
    if (tok.startsWith('`') && tok.endsWith('`') && tok.length > 2) {
      return (
        <code
          key={i}
          className="px-1.5 py-0.5 rounded bg-[var(--tv-bg-elevated)] font-mono text-[11px] text-[var(--tv-text-primary)]"
        >
          {tok.slice(1, -1)}
        </code>
      );
    }
    return <span key={i}>{tok}</span>;
  });
}

function FormattedAgentText({ text }: { text: string }) {
  const lines = text.split('\n');
  return (
    <div className="space-y-1.5 text-[12.5px] leading-[1.6] text-[var(--tv-text-primary)] break-words">
      {lines.map((raw, idx) => {
        const line = raw.trimEnd();
        if (!line.trim()) return <div key={idx} className="h-1" />;
        if (line.startsWith('### ')) {
          return (
            <div
              key={idx}
              className="text-[12.5px] font-semibold text-[var(--tv-text-primary)] pt-1.5"
            >
              {renderInlineFormatting(line.slice(4))}
            </div>
          );
        }
        if (line.startsWith('## ')) {
          return (
            <div
              key={idx}
              className="text-[13px] font-bold tracking-[-0.01em] text-[var(--tv-text-primary)] pt-1.5"
            >
              {renderInlineFormatting(line.slice(3))}
            </div>
          );
        }
        if (/^[-•*]\s+/.test(line.trimStart())) {
          const clean = line.trimStart().replace(/^[-•*]\s+/, '');
          return (
            <div key={idx} className="flex items-start gap-2 pl-1">
              <span className="text-[var(--tv-text-muted)] select-none">–</span>
              <div className="flex-1 min-w-0">{renderInlineFormatting(clean)}</div>
            </div>
          );
        }
        return <div key={idx}>{renderInlineFormatting(line)}</div>;
      })}
    </div>
  );
}

interface ConfirmationCardProps {
  action: PendingAgentAction;
  busyState: 'confirming' | 'rejecting' | null;
  resolutionNote?: string;
  onConfirm: (id: string) => void;
  onReject: (id: string) => void;
}

function AgentConfirmationCard({
  action,
  busyState,
  resolutionNote,
  onConfirm,
  onReject,
}: ConfirmationCardProps) {
  const isPending = action.status === 'pending';
  const isConfirmed = action.status === 'confirmed';
  const isRejected = action.status === 'rejected';
  const isExpired = action.status === 'expired';

  return (
    <div
      data-testid="agent-confirmation-card"
      data-action-id={action.id}
      data-action-status={action.status}
      className="rounded-[9px] border border-[var(--tv-border-strong)] bg-[var(--tv-bg-elevated)] shadow-[var(--tv-specular)] p-3 flex flex-col gap-2.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <ShieldAlert
            className="w-3.5 h-3.5 text-[var(--tv-text-primary)] shrink-0"
            strokeWidth={1.8}
          />
          <span className="text-[10.5px] font-mono uppercase tracking-[0.06em] text-[var(--tv-text-muted)] truncate">
            {formatActionKindLabel(action.kind)}
          </span>
          <span className="px-1.5 py-0.5 rounded-[4px] border border-[var(--tv-border)] bg-[var(--tv-bg-panel)] font-mono text-[10.5px] font-semibold text-[var(--tv-text-primary)]">
            {action.symbol}
          </span>
        </div>

        <span
          className={`px-1.5 py-0.5 rounded-[4px] border text-[10px] font-mono uppercase shrink-0 ${
            isConfirmed
              ? 'border-[var(--tv-bull)]/40 bg-[var(--tv-bull)]/12 text-[var(--tv-bull)]'
              : isRejected || isExpired
                ? 'border-[var(--tv-bear)]/35 bg-[var(--tv-bear)]/10 text-[var(--tv-bear)]'
                : 'border-[var(--tv-border-strong)] bg-[var(--tv-bg-panel)] text-[var(--tv-text-secondary)]'
          }`}
        >
          {isConfirmed
            ? 'Confirmed'
            : isRejected
              ? 'Rejected'
              : isExpired
                ? 'Expired'
                : 'Approval Required'}
        </span>
      </div>

      <div className="text-[12px] font-medium leading-snug text-[var(--tv-text-primary)]">
        {action.summary}
      </div>

      {action.riskNote && (
        <div className="px-2.5 py-1.5 rounded-[6px] border border-[var(--tv-border)] bg-[var(--tv-bg-panel)] text-[11px] leading-snug text-[var(--tv-text-secondary)] flex items-start gap-1.5">
          <AlertTriangle className="w-3 h-3 text-[var(--tv-text-muted)] shrink-0 mt-0.5" />
          <span>{action.riskNote}</span>
        </div>
      )}

      {resolutionNote && (
        <div className="text-[11px] font-mono text-[var(--tv-text-secondary)]">
          {resolutionNote}
        </div>
      )}

      {isPending && (
        <div className="flex items-center justify-end gap-2 pt-0.5">
          <button
            type="button"
            data-testid="agent-reject-btn"
            disabled={busyState !== null}
            onClick={() => onReject(action.id)}
            className="h-[28px] px-2.5 rounded-[6px] border border-[var(--tv-border-strong)] bg-[var(--tv-bg-panel)] hover:bg-[var(--tv-bg-hover)] text-[11.5px] font-medium text-[var(--tv-text-secondary)] hover:text-[var(--tv-text-primary)] disabled:opacity-45 transition-colors cursor-pointer"
          >
            {busyState === 'rejecting' ? 'Rejecting…' : 'Reject'}
          </button>
          <button
            type="button"
            data-testid="agent-confirm-btn"
            disabled={busyState !== null}
            onClick={() => onConfirm(action.id)}
            className="h-[28px] px-3 rounded-[6px] bg-[var(--tv-cta-bg)] hover:bg-[var(--tv-cta-hover)] text-[var(--tv-cta-text)] text-[11.5px] font-semibold tracking-[-0.01em] disabled:opacity-45 inline-flex items-center gap-1.5 transition-colors cursor-pointer"
          >
            {busyState === 'confirming' ? (
              <>
                <Loader2 className="w-3 h-3 animate-spin" />
                <span>Executing…</span>
              </>
            ) : (
              <span>Confirm &amp; Execute</span>
            )}
          </button>
        </div>
      )}
    </div>
  );
}

export function AIAssistantPanel() {
  const symbol = useWorkspaceStore((s) => s.symbol);
  const timeframe = useWorkspaceStore((s) => s.timeframe);
  const bars = useWorkspaceStore((s) => s.bars);
  const indicators = useWorkspaceStore((s) => s.indicators);
  const chartOverlay = useWorkspaceStore((s) => s.chartOverlay);
  const aiRangeSelection = useWorkspaceStore((s) => s.aiRangeSelection);
  const setAIRangeSelection = useWorkspaceStore((s) => s.setAIRangeSelection);
  const aiMessages = useWorkspaceStore((s) => s.aiMessages);
  const appendAIMessage = useWorkspaceStore((s) => s.appendAIMessage);
  const clearAIMessages = useWorkspaceStore((s) => s.clearAIMessages);
  const executeAIChartActions = useWorkspaceStore((s) => s.executeAIChartActions);
  const loadedStrategy = useWorkspaceStore((s) => s.loadedStrategy);
  const backtestReport = useWorkspaceStore((s) => s.backtestReport);
  const watchlist = useWorkspaceStore((s) => s.watchlist);
  const showSmcOverlay = useWorkspaceStore((s) => s.showSmcOverlay);
  const showVolumeProfile = useWorkspaceStore((s) => s.showVolumeProfile);
  const showSessionsOverlay = useWorkspaceStore((s) => s.showSessionsOverlay);
  const toggleSmcOverlay = useWorkspaceStore((s) => s.toggleSmcOverlay);
  const toggleVolumeProfile = useWorkspaceStore((s) => s.toggleVolumeProfile);
  const toggleSessionsOverlay = useWorkspaceStore((s) => s.toggleSessionsOverlay);
  const setConnectionStatus = useWorkspaceStore((s) => s.setConnectionStatus);
  const activeAgentProvider = useWorkspaceStore((s) => s.activeAgentProvider);
  const agentProviders = useWorkspaceStore((s) => s.agentProviders);
  const setActiveAgentProvider = useWorkspaceStore((s) => s.setActiveAgentProvider);
  const openConnectionsModal = useWorkspaceStore((s) => s.openConnectionsModal);
  const refreshPaperAccount = useWorkspaceStore((s) => s.refreshPaperAccount);

  const activeProviderSummary = useMemo(
    () => agentProviders.find((p) => p.id === activeAgentProvider),
    [agentProviders, activeAgentProvider],
  );

  const symbolInfo = useWorkspaceStore((s) => s.symbolInfo);
  const [prompt, setPrompt] = useState('');
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingDepth>('LOW');
  const [loading, setLoading] = useState(false);
  const [activePhase, setActivePhase] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [stepMetaById, setStepMetaById] = useState<Record<string, AgentMessageMeta>>({});
  const [providerMenuOpen, setProviderMenuOpen] = useState(false);
  const [depthMenuOpen, setDepthMenuOpen] = useState(false);
  const [sessionsMenuOpen, setSessionsMenuOpen] = useState(false);

  // Streaming, failover, quota, sessions & confirmation state
  const [streamingText, setStreamingText] = useState('');
  const [liveSteps, setLiveSteps] = useState<AgentToolStep[]>([]);
  const [liveFailovers, setLiveFailovers] = useState<AgentFailoverRecord[]>([]);
  const [quota, setQuota] = useState<AgentQuotaSummary | null>(null);
  const [sessions, setSessions] = useState<AgentSessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [loadingSession, setLoadingSession] = useState(false);
  const [actionsById, setActionsById] = useState<Record<string, PendingAgentAction>>({});
  const [liveActionIds, setLiveActionIds] = useState<string[]>([]);
  const [actionBusyById, setActionBusyById] = useState<
    Record<string, 'confirming' | 'rejecting' | undefined>
  >({});
  const [actionNoteById, setActionNoteById] = useState<Record<string, string>>({});

  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const composerMenusRef = useRef<HTMLDivElement | null>(null);
  const headerMenusRef = useRef<HTMLDivElement | null>(null);

  const refreshQuotaAndSessions = useCallback(async () => {
    const [quotaRes, sessionsRes] = await Promise.all([
      apiClient.getAgentQuota().catch(() => null),
      apiClient.getAgentSessions().catch(() => null),
    ]);
    if (quotaRes?.ok && quotaRes.quota) {
      setQuota(quotaRes.quota);
    }
    if (sessionsRes?.ok && Array.isArray(sessionsRes.sessions)) {
      setSessions(sessionsRes.sessions);
    }
  }, []);

  useEffect(() => {
    void refreshQuotaAndSessions();
  }, [refreshQuotaAndSessions]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [aiMessages.length, loading, streamingText, liveSteps.length, liveActionIds.length]);

  useEffect(() => {
    if (!providerMenuOpen && !depthMenuOpen && !sessionsMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        !composerMenusRef.current?.contains(target) &&
        !headerMenusRef.current?.contains(target)
      ) {
        setProviderMenuOpen(false);
        setDepthMenuOpen(false);
        setSessionsMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [providerMenuOpen, depthMenuOpen, sessionsMenuOpen]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const liveBrief = useMemo(() => {
    const lastBar = bars[bars.length - 1];
    if (!lastBar) return null;
    const wlMatch = watchlist.find((w) => w.symbol === symbol);
    const infoMatch = symbolInfo && symbolInfo.symbol === symbol ? symbolInfo : null;
    const decimals = lastBar.close < 10 ? 4 : 2;
    const dayHigh = infoMatch?.dayHigh ?? wlMatch?.dayHigh ?? lastBar.high;
    const dayLow = infoMatch?.dayLow ?? wlMatch?.dayLow ?? lastBar.low;
    const dailyPct =
      infoMatch?.changePercent ??
      wlMatch?.changePercent ??
      (lastBar.open > 0 ? ((lastBar.close - lastBar.open) / lastBar.open) * 100 : 0);
    return {
      price: lastBar.close.toFixed(decimals),
      high: dayHigh.toFixed(decimals),
      low: dayLow.toFixed(decimals),
      pct: dailyPct,
    };
  }, [bars, symbol, symbolInfo, watchlist]);

  const activeProviderLabel =
    activeProviderSummary?.label ??
    PROVIDER_OPTIONS.find((p) => p.id === activeAgentProvider)?.label ??
    'Gemini';
  const depthLabel =
    thinkingLevel === 'HIGH' ? 'Deep' : thinkingLevel === 'MEDIUM' ? 'Balanced' : 'Fast';

  const buildChartContext = (): ChartContextPayload => ({
    symbol,
    timeframe,
    lastBar: bars[bars.length - 1],
    activeIndicators: indicators
      .filter((i) => i.visible)
      .map((i) => ({ id: i.id, name: i.name, params: i.params })),
    selectedRange: aiRangeSelection,
    chartOverlay,
    recentBars: bars.slice(-24),
  });

  const conversationHistory = useMemo<AgentChatTurn[]>(() => {
    return aiMessages
      .slice(-8)
      .map((m) => ({ role: m.role, text: m.text }));
  }, [aiMessages]);

  const stopAgent = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setLoading(false);
    setActivePhase(null);
  };

  const startNewSession = () => {
    stopAgent();
    setActiveSessionId(null);
    clearAIMessages();
    setStepMetaById({});
    setActionsById({});
    setLiveActionIds([]);
    setActionNoteById({});
    setStreamingText('');
    setLiveSteps([]);
    setLiveFailovers([]);
    setErrorMsg(null);
    setSessionsMenuOpen(false);
  };

  const handleLoadSession = async (sessionId: string) => {
    if (loadingSession) return;
    stopAgent();
    setLoadingSession(true);
    setErrorMsg(null);
    try {
      const res = await apiClient.getAgentSession(sessionId);
      if (!res.ok || !res.session) {
        setErrorMsg('Unable to load selected session.');
        return;
      }
      clearAIMessages();
      const nextMeta: Record<string, AgentMessageMeta> = {};
      const nextActions: Record<string, PendingAgentAction> = {};
      for (const msg of res.session.messages) {
        const actionIds: string[] = [];
        if (Array.isArray(msg.pendingActions)) {
          for (const act of msg.pendingActions) {
            nextActions[act.id] = act;
            actionIds.push(act.id);
          }
        }
        if (msg.role === 'assistant') {
          nextMeta[msg.id] = {
            steps: msg.steps,
            durationMs: msg.durationMs,
            pendingActionIds: actionIds.length > 0 ? actionIds : undefined,
            tokensIn: msg.tokensIn,
            tokensOut: msg.tokensOut,
            estimatedCostUsd: msg.estimatedCostUsd,
          };
        }
        appendAIMessage({
          id: msg.id,
          role: msg.role,
          provider: (msg.provider as AgentProviderId | undefined) ?? activeAgentProvider,
          text: msg.text,
          symbol: res.session.symbol || symbol,
          timeframe: (res.session.timeframe as typeof timeframe) || timeframe,
          timestamp: msg.createdAt,
          modelLabel: msg.model
            ? `${msg.model}${msg.steps?.length ? ` · ${msg.steps.length} tool${msg.steps.length === 1 ? '' : 's'}` : ''}`
            : undefined,
          chartActions: msg.chartActions,
          toolCalls: msg.steps?.map((st) => ({
            tool: st.tool,
            label: st.label,
            durationMs: st.durationMs,
            status: st.status,
          })),
        });
      }
      setStepMetaById(nextMeta);
      setActionsById(nextActions);
      setLiveActionIds([]);
      setLiveFailovers([]);
      setStreamingText('');
      setActiveSessionId(res.session.id);
      setSessionsMenuOpen(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load session.');
    } finally {
      setLoadingSession(false);
    }
  };

  const handleDeleteSession = async (sessionId: string) => {
    try {
      await apiClient.deleteAgentSession(sessionId);
      setSessions((prev) => prev.filter((s) => s.id !== sessionId));
      if (activeSessionId === sessionId) {
        startNewSession();
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to delete session.');
    }
  };

  const handleConfirmAction = async (actionId: string) => {
    setActionBusyById((prev) => ({ ...prev, [actionId]: 'confirming' }));
    setErrorMsg(null);
    try {
      const res = await apiClient.confirmAgentAction(actionId);
      if (res.action) {
        setActionsById((prev) => ({ ...prev, [actionId]: res.action! }));
      } else if (res.ok) {
        setActionsById((prev) => {
          const cur = prev[actionId];
          return cur ? { ...prev, [actionId]: { ...cur, status: 'confirmed' } } : prev;
        });
      }
      if (!res.ok) {
        setErrorMsg(res.message || 'Action confirmation failed.');
      } else {
        setActionNoteById((prev) => ({
          ...prev,
          [actionId]: res.message || 'Action executed via institutional OMS.',
        }));
        void refreshPaperAccount();
      }
    } catch (err) {
      const msg =
        err instanceof ApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : 'Failed to confirm action.';
      setErrorMsg(msg);
    } finally {
      setActionBusyById((prev) => ({ ...prev, [actionId]: undefined }));
    }
  };

  const handleRejectAction = async (actionId: string) => {
    setActionBusyById((prev) => ({ ...prev, [actionId]: 'rejecting' }));
    setErrorMsg(null);
    try {
      const res = await apiClient.rejectAgentAction(actionId);
      if (res.action) {
        setActionsById((prev) => ({ ...prev, [actionId]: res.action! }));
      } else if (res.ok) {
        setActionsById((prev) => {
          const cur = prev[actionId];
          return cur ? { ...prev, [actionId]: { ...cur, status: 'rejected' } } : prev;
        });
      }
      if (!res.ok) {
        setErrorMsg(res.message || 'Action rejection failed.');
      } else {
        setActionNoteById((prev) => ({
          ...prev,
          [actionId]: res.message || 'Proposal rejected — no order executed.',
        }));
      }
    } catch (err) {
      const msg =
        err instanceof ApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : 'Failed to reject action.';
      setErrorMsg(msg);
    } finally {
      setActionBusyById((prev) => ({ ...prev, [actionId]: undefined }));
    }
  };

  const runAgentMission = async (rawPrompt: string) => {
    const trimmed = rawPrompt.trim();
    if (!trimmed || loading) return;

    // Instant sub-50ms deterministic slash tools for power users
    if (trimmed.startsWith('/')) {
      const localRes = runLocalCopilotCommand(trimmed, {
        symbol,
        timeframe,
        bars,
        watchlist,
      });
      if (localRes) {
        appendAIMessage({
          id: `u-${Date.now().toString(36)}`,
          role: 'user',
          provider: activeAgentProvider,
          text: trimmed,
          symbol,
          timeframe,
          timestamp: new Date().toISOString(),
        });
        if (localRes.chartActions.length > 0) {
          await executeAIChartActions(localRes.chartActions);
        }
        appendAIMessage({
          id: `a-local-${Date.now().toString(36)}`,
          role: 'assistant',
          provider: activeAgentProvider,
          text: localRes.text,
          symbol,
          timeframe,
          timestamp: new Date().toISOString(),
          modelLabel: 'Quant Engine',
          chartActions: localRes.chartActions,
          toolCalls: localRes.toolCalls,
        });
        setPrompt('');
        return;
      }
    }

    setErrorMsg(null);
    setLoading(true);
    setStreamingText('');
    setLiveSteps([]);
    setLiveFailovers([]);
    setLiveActionIds([]);

    const providerLabel = activeProviderSummary?.label ?? activeAgentProvider.toUpperCase();
    setActivePhase(`Streaming ${providerLabel} on ${symbol} (${timeframe})…`);

    const userMsgId = `u-${Date.now().toString(36)}`;
    appendAIMessage({
      id: userMsgId,
      role: 'user',
      provider: activeAgentProvider,
      text: trimmed,
      symbol,
      timeframe,
      timestamp: new Date().toISOString(),
    });
    setPrompt('');

    const controller = new AbortController();
    abortRef.current = controller;

    let accumulatedText = '';
    const collectedSteps: AgentToolStep[] = [];
    const collectedFailovers: AgentFailoverRecord[] = [];
    const collectedActionIds: string[] = [];
    let streamError: string | null = null;

    try {
      const doneEvent = await apiClient.streamTradingAgent(
        {
          prompt: trimmed,
          provider: activeAgentProvider,
          sessionId: activeSessionId ?? undefined,
          history: conversationHistory,
          chartContext: buildChartContext(),
          watchlistSymbols: watchlist.map((w) => w.symbol),
          loadedStrategy,
          activeBacktestReport: backtestReport,
          thinkingLevel: thinkingLevel.toLowerCase() as 'low' | 'medium' | 'high',
        },
        {
          signal: controller.signal,
          onEvent: (ev) => {
            switch (ev.type) {
              case 'status':
                setActivePhase(ev.message);
                break;
              case 'failover': {
                const rec: AgentFailoverRecord = {
                  fromProvider: ev.fromProvider,
                  toProvider: ev.toProvider,
                  reason: ev.reason,
                };
                collectedFailovers.push(rec);
                setLiveFailovers((prev) => [...prev, rec]);
                setActivePhase(
                  `Failover: ${formatProviderName(ev.fromProvider)} -> ${formatProviderName(ev.toProvider)}`,
                );
                break;
              }
              case 'step':
                collectedSteps.push(ev.step);
                setLiveSteps((prev) => [...prev, ev.step]);
                setActivePhase(`Completed ${ev.step.label || ev.step.tool}`);
                break;
              case 'token':
                accumulatedText += ev.delta;
                setStreamingText(accumulatedText);
                break;
              case 'confirmation_required':
                setActionsById((prev) => ({ ...prev, [ev.action.id]: ev.action }));
                if (!collectedActionIds.includes(ev.action.id)) {
                  collectedActionIds.push(ev.action.id);
                  setLiveActionIds((prev) =>
                    prev.includes(ev.action.id) ? prev : [...prev, ev.action.id],
                  );
                }
                break;
              case 'quota':
                setQuota(ev.quota);
                break;
              case 'error':
                streamError = ev.message || 'Autonomous agent run failed.';
                setErrorMsg(streamError);
                break;
              case 'done':
                break;
            }
          },
        },
      );

      if (streamError && !doneEvent) {
        if (activeAgentProvider === 'gemini' || activeAgentProvider === 'opencode') {
          setConnectionStatus(activeAgentProvider, 'error');
        }
        return;
      }

      if (activeAgentProvider === 'gemini' || activeAgentProvider === 'opencode') {
        setConnectionStatus(activeAgentProvider, 'connected');
      }

      const finalSteps = doneEvent?.steps ?? collectedSteps;
      const finalChartActions = doneEvent?.chartActions ?? [];
      const finalPendingActions = doneEvent?.pendingActions ?? [];
      for (const act of finalPendingActions) {
        setActionsById((prev) => ({ ...prev, [act.id]: act }));
        if (!collectedActionIds.includes(act.id)) {
          collectedActionIds.push(act.id);
        }
      }

      if (doneEvent?.sessionId) {
        setActiveSessionId(doneEvent.sessionId);
      }

      if (finalChartActions.length > 0) {
        setActivePhase(`Applying ${finalChartActions.length} terminal action(s)…`);
        await executeAIChartActions(finalChartActions);
      }

      const finalText = doneEvent?.text || accumulatedText || 'Completed mission.';
      const finalProvider =
        (doneEvent?.provider as AgentProviderId | undefined) ?? activeAgentProvider;
      const finalModel = doneEvent?.model ?? activeProviderLabel;
      const assistantId = `a-${Date.now().toString(36)}`;

      setStepMetaById((prev) => ({
        ...prev,
        [assistantId]: {
          steps: finalSteps,
          durationMs: doneEvent?.durationMs,
          failovers: collectedFailovers.length > 0 ? [...collectedFailovers] : undefined,
          pendingActionIds:
            collectedActionIds.length > 0 ? [...collectedActionIds] : undefined,
          tokensIn: doneEvent?.tokensIn,
          tokensOut: doneEvent?.tokensOut,
          estimatedCostUsd: doneEvent?.estimatedCostUsd,
        },
      }));

      appendAIMessage({
        id: assistantId,
        role: 'assistant',
        provider: finalProvider,
        text: finalText,
        symbol: useWorkspaceStore.getState().symbol,
        timeframe: useWorkspaceStore.getState().timeframe,
        timestamp: new Date().toISOString(),
        modelLabel: `${finalModel} · ${finalSteps.length} tool${finalSteps.length === 1 ? '' : 's'}`,
        chartActions: finalChartActions,
        toolCalls: finalSteps.map((st) => ({
          tool: st.tool,
          label: st.label,
          durationMs: st.durationMs,
          status: st.status,
        })),
      });

      void refreshQuotaAndSessions();
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') {
        if (accumulatedText.trim().length > 0) {
          const partialId = `a-abort-${Date.now().toString(36)}`;
          setStepMetaById((prev) => ({
            ...prev,
            [partialId]: {
              steps: collectedSteps,
              failovers: collectedFailovers.length > 0 ? [...collectedFailovers] : undefined,
              pendingActionIds:
                collectedActionIds.length > 0 ? [...collectedActionIds] : undefined,
            },
          }));
          appendAIMessage({
            id: partialId,
            role: 'assistant',
            provider: activeAgentProvider,
            text: `${accumulatedText}\n\n*(Stopped by user)*`,
            symbol: useWorkspaceStore.getState().symbol,
            timeframe: useWorkspaceStore.getState().timeframe,
            timestamp: new Date().toISOString(),
            modelLabel: `${activeProviderLabel} · stopped`,
          });
        }
        setErrorMsg('Agent run stopped.');
      } else {
        const msg =
          err instanceof ApiError
            ? err.code === 'QUOTA_EXCEEDED'
              ? `Daily token quota reached: ${err.message}`
              : err.message
            : err instanceof Error
              ? err.message
              : 'Autonomous agent request failed.';
        if (activeAgentProvider === 'gemini' || activeAgentProvider === 'opencode') {
          setConnectionStatus(activeAgentProvider, 'error');
        }
        setErrorMsg(msg);
      }
    } finally {
      abortRef.current = null;
      setLoading(false);
      setActivePhase(null);
      setStreamingText('');
      setLiveSteps([]);
      setLiveActionIds([]);
    }
  };

  const handleInstantSR = async () => {
    if (bars.length < 7) {
      setErrorMsg('Load at least 7 bars to detect clustered support & resistance.');
      return;
    }
    const t0 = performance.now();
    const zones = computeClusteredSupportResistance(bars, 2);
    const actions: AIChartAction[] = zones.map((z) => ({
      type: 'draw_hline',
      label: `${z.kind === 'resistance' ? 'Res' : 'Sup'} ${z.price}`,
      payload: {
        price: z.price,
        color: z.kind === 'resistance' ? '#f43f5e' : '#10b981',
        label: `${z.strength.toUpperCase()} ${z.kind === 'resistance' ? 'RES' : 'SUP'} ${z.price} (${z.touches}x)`,
      },
    }));
    await executeAIChartActions(actions);
    const elapsed = Math.max(1, Math.round(performance.now() - t0));
    appendAIMessage({
      id: `a-sr-${Date.now().toString(36)}`,
      role: 'assistant',
      provider: activeAgentProvider,
      text: `Plotted ${zones.length} ATR-clustered Support/Resistance levels on **${symbol} (${timeframe})**:\n${zones
        .map(
          (z) =>
            `• **${z.kind.toUpperCase()}** @ \`${z.price}\` (${z.touches} touches · ${z.strength})`,
        )
        .join('\n')}`,
      symbol,
      timeframe,
      timestamp: new Date().toISOString(),
      modelLabel: 'Quant Engine',
      chartActions: actions,
      toolCalls: [
        {
          tool: 'detect_clustered_sr',
          label: `Clustered S/R (${zones.length})`,
          durationMs: elapsed,
          status: 'ok',
        },
      ],
    });
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void runAgentMission(prompt);
  };

  const quotaPct = useMemo(() => {
    if (!quota || quota.dailyTokenQuota <= 0) return 0;
    return Math.min(100, Math.round((quota.tokensUsedToday / quota.dailyTokenQuota) * 100));
  }, [quota]);

  const missions = [
    {
      id: 'audit',
      testId: 'agent-mission-audit',
      title: 'Audit & Trade Plan',
      desc: `S/R zones, SMC & 2:1 setup on ${symbol}`,
      icon: Crosshair,
      prompt: `Perform a complete quantitative audit of ${symbol} on ${timeframe}. Compute live indicators, plot clustered S/R levels, enable SMC overlay, and draw a risk-sized 3-anchor Long or Short Position setup based on the current trend regime with >= 2:1 R:R.`,
    },
    {
      id: 'scan',
      testId: 'agent-mission-scan',
      title: 'Watchlist Alpha Scan',
      desc: `Rank symbols on ${timeframe} & open #1 setup`,
      icon: Compass,
      prompt: `Scan my entire watchlist on ${timeframe}, rank the highest-conviction trend or breakout setup, switch the chart to the #1 symbol, and plot its key support and resistance levels.`,
    },
    {
      id: 'backtest',
      testId: 'agent-mission-backtest',
      title: 'Compile & Backtest',
      desc: 'Zero-lookahead strategy & Sharpe audit',
      icon: FlaskConical,
      prompt: `Analyze ${symbol} (${timeframe}) regime first, then compile and run a zero-lookahead backtest tailored to this regime (e.g. EMA/ADX trend or RSI/BB mean-reversion with strict SL and TP), load the results into the Strategy Tester, and critique the Sharpe, drawdown, and profit factor.`,
    },
    {
      id: 'deploy',
      testId: 'agent-mission-deploy',
      title: 'Sweep & Deploy Bot',
      desc: 'Parameter sweep & $100k paper bot',
      icon: PlayCircle,
      prompt: loadedStrategy
        ? `Run a parameter sweep on my loaded strategy "${loadedStrategy.spec.name}" on ${symbol} (${timeframe}) to check risk-adjusted stability, then propose deploying the strategy to the live $100k Paper Forward-Test workstation.`
        : `Build a disciplined zero-lookahead EMA 9/21 + RSI momentum strategy for ${symbol} (${timeframe}), backtest it, and propose deploying it as an active Paper Forward-Test Bot.`,
    },
  ];

  return (
    <div
      className="h-full flex flex-col min-h-0 bg-[var(--tv-bg-panel)]"
      data-testid="ai-agent-panel"
    >
      {/* Minimal Architectural Header with Sessions & + New Session */}
      <div
        ref={headerMenusRef}
        className="h-[44px] px-3.5 border-b border-[var(--tv-border)] flex items-center justify-between gap-2 shrink-0 relative"
      >
        <div className="flex items-center gap-2 min-w-0">
          <Sparkles
            className="w-3.5 h-3.5 text-[var(--tv-text-primary)] shrink-0"
            strokeWidth={1.8}
          />
          <span className="text-[13px] font-semibold tracking-[-0.015em] text-[var(--tv-text-primary)] truncate">
            Trading Agent
          </span>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {/* Persisted Sessions Popover Trigger */}
          <div className="relative">
            <button
              type="button"
              data-testid="agent-sessions-trigger"
              aria-label="Recent AI sessions"
              aria-expanded={sessionsMenuOpen}
              title="Recent AI Sessions"
              onClick={() => {
                setSessionsMenuOpen((v) => !v);
                setProviderMenuOpen(false);
                setDepthMenuOpen(false);
                if (!sessionsMenuOpen) {
                  void refreshQuotaAndSessions();
                }
              }}
              className="h-[26px] px-2 rounded-[6px] text-[11px] font-medium text-[var(--tv-text-muted)] hover:bg-[var(--tv-bg-hover)] hover:text-[var(--tv-text-primary)] flex items-center gap-1 transition-colors cursor-pointer"
            >
              <History className="w-3 h-3 shrink-0" />
              <span className="hidden xl:inline">Sessions</span>
              {sessions.length > 0 && (
                <span className="font-mono text-[10px] text-[var(--tv-text-secondary)]">
                  {sessions.length}
                </span>
              )}
            </button>

            {sessionsMenuOpen && (
              <div
                data-testid="agent-sessions-menu"
                className="absolute top-[32px] right-0 z-50 w-[264px] rounded-[9px] border border-[var(--tv-border-strong)] bg-[var(--tv-bg-elevated)] shadow-[0_18px_48px_rgba(0,0,0,0.45)] overflow-hidden"
              >
                <div className="px-3 py-2 border-b border-[var(--tv-border)] flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold text-[var(--tv-text-primary)]">
                    Recent Sessions
                  </span>
                  <button
                    type="button"
                    onClick={startNewSession}
                    className="h-[22px] px-2 rounded-[5px] bg-[var(--tv-cta-bg)] hover:bg-[var(--tv-cta-hover)] text-[var(--tv-cta-text)] text-[10.5px] font-semibold inline-flex items-center gap-1 cursor-pointer transition-colors"
                  >
                    <Plus className="w-3 h-3" />
                    <span>New Session</span>
                  </button>
                </div>

                <div className="max-h-[240px] overflow-y-auto divide-y divide-[var(--tv-border-subtle)]">
                  {sessions.length === 0 ? (
                    <div className="px-3 py-4 text-[11.5px] text-[var(--tv-text-muted)] text-center">
                      No saved sessions yet.
                    </div>
                  ) : (
                    sessions.map((sess) => {
                      const isCurrent = activeSessionId === sess.id;
                      return (
                        <div
                          key={sess.id}
                          className={`group px-3 py-2 flex items-center justify-between gap-2 hover:bg-[var(--tv-bg-hover)] transition-colors ${
                            isCurrent ? 'bg-[var(--tv-bg-active)]/60' : ''
                          }`}
                        >
                          <button
                            type="button"
                            disabled={loadingSession}
                            onClick={() => void handleLoadSession(sess.id)}
                            className="flex-1 min-w-0 text-left cursor-pointer"
                          >
                            <div className="text-[11.5px] font-medium text-[var(--tv-text-primary)] truncate">
                              {sess.title}
                            </div>
                            <div className="text-[10px] font-mono text-[var(--tv-text-muted)] flex items-center gap-1.5 mt-0.5 tabular-nums">
                              <span>
                                {sess.symbol} · {sess.timeframe}
                              </span>
                              <span>·</span>
                              <span>{sess.messageCount} msgs</span>
                              <span>·</span>
                              <span>{formatRelativeTime(sess.updatedAt)}</span>
                            </div>
                          </button>
                          <button
                            type="button"
                            aria-label={`Delete session ${sess.title}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleDeleteSession(sess.id);
                            }}
                            className="w-6 h-6 rounded-[5px] flex items-center justify-center text-[var(--tv-text-muted)] hover:text-[var(--tv-bear)] hover:bg-[var(--tv-bg-panel)] opacity-60 group-hover:opacity-100 transition-opacity cursor-pointer shrink-0"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            )}
          </div>

          {/* + New Session Button */}
          <button
            type="button"
            data-testid="agent-new-session-btn"
            aria-label="Start new AI session"
            title="New Session"
            onClick={startNewSession}
            className="h-[26px] px-2 rounded-[6px] border border-[var(--tv-border)] bg-[var(--tv-bg-elevated)] hover:bg-[var(--tv-bg-hover)] text-[10.5px] font-medium text-[var(--tv-text-secondary)] hover:text-[var(--tv-text-primary)] inline-flex items-center gap-1 whitespace-nowrap transition-colors cursor-pointer"
          >
            <Plus className="w-3 h-3 shrink-0" />
            <span>New Session</span>
          </button>

          {/* Provider Keys Trigger */}
          <button
            type="button"
            data-testid="agent-configure-provider-btn"
            aria-label="Configure AI API Keys and OpenCode"
            title="Configure Gemini, Claude, ChatGPT, Groq API keys or OpenCode"
            onClick={() => openConnectionsModal(activeAgentProvider)}
            className={`h-[26px] px-2 rounded-[6px] text-[11px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer ${
              activeProviderSummary && !activeProviderSummary.configured
                ? 'border border-[var(--tv-bear)]/35 bg-[var(--tv-bear)]/10 text-[var(--tv-bear)] hover:bg-[var(--tv-bear)]/15'
                : 'text-[var(--tv-text-muted)] hover:bg-[var(--tv-bg-hover)] hover:text-[var(--tv-text-primary)]'
            }`}
          >
            <KeyRound className="w-3 h-3 shrink-0" />
            <span>
              {activeProviderSummary && !activeProviderSummary.configured ? 'Add Key' : 'Keys'}
            </span>
          </button>
        </div>
      </div>

      {/* Compact Quick Bar (only shown once conversation starts so chat keeps maximum height) */}
      {aiMessages.length > 0 && (
        <div className="px-3 py-1.5 border-b border-[var(--tv-border)] flex items-center gap-1 overflow-x-auto no-scrollbar shrink-0">
          {missions.map((m) => (
            <button
              key={m.id}
              type="button"
              disabled={loading}
              data-testid={m.testId}
              onClick={() => void runAgentMission(m.prompt)}
              className="h-[24px] px-2 rounded-[5px] text-[11px] font-medium text-[var(--tv-text-secondary)] hover:bg-[var(--tv-bg-hover)] hover:text-[var(--tv-text-primary)] whitespace-nowrap shrink-0 disabled:opacity-45 cursor-pointer transition-colors"
            >
              {m.title}
            </button>
          ))}
          <button
            type="button"
            onClick={() => void handleInstantSR()}
            className="h-[24px] px-2 rounded-[5px] text-[11px] font-medium text-[var(--tv-text-secondary)] hover:bg-[var(--tv-bg-hover)] hover:text-[var(--tv-text-primary)] whitespace-nowrap shrink-0 cursor-pointer transition-colors"
          >
            Auto S/R
          </button>
        </div>
      )}

      {/* Active Context Strip (AI Range or Loaded Strategy) */}
      {(aiRangeSelection || loadedStrategy) && (
        <div className="px-4 py-2 border-b border-[var(--tv-border)] bg-[var(--tv-bg-elevated)]/40 flex flex-col gap-1.5 shrink-0 text-[11px]">
          {aiRangeSelection && (
            <div className="flex items-center justify-between gap-2 text-[var(--tv-text-primary)]">
              <span className="truncate font-medium">
                Range selected · {aiRangeSelection.barCount} bars
              </span>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  disabled={loading}
                  onClick={() =>
                    void runAgentMission(
                      `Analyze the selected ${aiRangeSelection.barCount}-bar chart range on ${symbol} (${timeframe}), identify key structure breaks, liquidity sweeps, and plot relevant levels.`,
                    )
                  }
                  className="px-2 py-0.5 rounded-[5px] bg-[var(--tv-cta-bg)] hover:bg-[var(--tv-cta-hover)] text-[var(--tv-cta-text)] text-[10.5px] font-semibold cursor-pointer transition-colors"
                >
                  Analyze
                </button>
                <button
                  type="button"
                  aria-label="Clear AI range selection"
                  onClick={() => setAIRangeSelection(null)}
                  className="p-0.5 text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)] cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            </div>
          )}
          {loadedStrategy && (
            <div className="flex items-center justify-between gap-2 text-[var(--tv-text-secondary)]">
              <span className="truncate">
                Strategy:{' '}
                <strong className="text-[var(--tv-text-primary)]">
                  {loadedStrategy.spec.name}
                </strong>
              </span>
              <span className="font-mono text-[10.5px] text-[var(--tv-text-muted)] shrink-0 tabular-nums">
                SL {loadedStrategy.spec.risk.stopLossPct}% / TP{' '}
                {loadedStrategy.spec.risk.takeProfitPct}%
              </span>
            </div>
          )}
        </div>
      )}

      {/* Error Banner */}
      {errorMsg && (
        <div
          data-testid="ai-error-banner"
          className="mx-4 mt-3 px-3 py-2 rounded-[7px] border border-[var(--tv-bear)]/35 bg-[var(--tv-bear)]/10 text-[var(--tv-bear)] text-[11.5px] flex items-start justify-between gap-2 shrink-0"
        >
          <span className="leading-snug">{errorMsg}</span>
          <button
            type="button"
            aria-label="Dismiss error"
            onClick={() => setErrorMsg(null)}
            className="shrink-0 p-0.5 hover:opacity-80 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Main Content Area: Live Instrument Brief + Borderless Command List OR Conversation Feed */}
      <div
        ref={scrollRef}
        data-testid="ai-response-list"
        className="flex-1 min-h-0 overflow-y-auto px-4 py-4 flex flex-col gap-4"
      >
        {aiMessages.length === 0 && !loading ? (
          <div className="flex flex-col gap-5">
            {/* Live Instrument Context Brief */}
            <div className="pb-4 border-b border-[var(--tv-border)]">
              <div className="flex items-baseline justify-between gap-2">
                <div className="flex items-baseline gap-2 min-w-0">
                  <span className="text-[13px] font-semibold tracking-[-0.015em] text-[var(--tv-text-primary)]">
                    {symbol}
                  </span>
                  <span className="text-[11px] font-mono text-[var(--tv-text-muted)]">
                    {timeframe}
                  </span>
                </div>
                {liveBrief && (
                  <span
                    className={`font-mono text-[11px] font-medium tabular-nums ${
                      liveBrief.pct >= 0 ? 'text-[var(--tv-bull)]' : 'text-[var(--tv-bear)]'
                    }`}
                  >
                    {liveBrief.pct >= 0 ? '+' : ''}
                    {liveBrief.pct.toFixed(2)}%
                  </span>
                )}
              </div>

              {liveBrief && (
                <div className="mt-2 flex items-baseline justify-between gap-3">
                  <span className="font-mono text-[22px] font-semibold tracking-[-0.03em] text-[var(--tv-text-primary)] tabular-nums leading-none">
                    {liveBrief.price}
                  </span>
                  <div className="flex items-center gap-2.5 text-[10.5px] font-mono text-[var(--tv-text-muted)] tabular-nums">
                    <span>
                      H <span className="text-[var(--tv-text-secondary)]">{liveBrief.high}</span>
                    </span>
                    <span>
                      L <span className="text-[var(--tv-text-secondary)]">{liveBrief.low}</span>
                    </span>
                  </div>
                </div>
              )}

              <p className="mt-2 text-[11.5px] leading-[1.5] text-[var(--tv-text-muted)]">
                {symbolInfo?.name ? `${symbolInfo.name} · ` : ''}Live streaming terminal agent with automatic failover and human-in-the-loop order confirmation.
              </p>
            </div>

            {/* Linear-Style Borderless Hairline Command List */}
            <div>
              <div className="text-[10.5px] font-medium text-[var(--tv-text-muted)] mb-1.5">
                Workflows
              </div>
              <div className="divide-y divide-[var(--tv-border)] border-y border-[var(--tv-border)] -mx-4">
                {missions.map((m) => {
                  const Icon = m.icon;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      disabled={loading}
                      data-testid={m.testId}
                      onClick={() => void runAgentMission(m.prompt)}
                      className="group w-full px-4 py-2.5 hover:bg-[var(--tv-bg-hover)]/70 flex items-center justify-between gap-3 text-left transition-colors disabled:opacity-45 cursor-pointer"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <Icon
                          className="w-[14px] h-[14px] text-[var(--tv-text-muted)] group-hover:text-[var(--tv-text-primary)] shrink-0 transition-colors"
                          strokeWidth={1.6}
                        />
                        <div className="min-w-0">
                          <div className="text-[12.5px] font-medium text-[var(--tv-text-primary)] leading-snug">
                            {m.title}
                          </div>
                          <div className="text-[11px] text-[var(--tv-text-muted)] truncate">
                            {m.desc}
                          </div>
                        </div>
                      </div>
                      <ArrowRight className="w-3.5 h-3.5 text-[var(--tv-text-muted)] opacity-0 group-hover:opacity-100 group-hover:translate-x-0.5 transition-all shrink-0" />
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Clean 2x3 Chart Overlays & Instant Tools Grid */}
            <div className="flex flex-col gap-2">
              <div className="text-[10.5px] font-medium text-[var(--tv-text-muted)]">
                Chart Overlays
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleInstantSR()}
                  className="h-[30px] px-2.5 rounded-[7px] border border-[var(--tv-border)] bg-transparent hover:bg-[var(--tv-bg-hover)] text-[11.5px] font-medium text-[var(--tv-text-secondary)] hover:text-[var(--tv-text-primary)] flex items-center justify-between transition-colors cursor-pointer"
                >
                  <span>Auto S/R</span>
                  <span className="text-[10px] font-mono text-[var(--tv-text-muted)]">/sr</span>
                </button>
                <button
                  type="button"
                  onClick={() => void runAgentMission('/fib')}
                  className="h-[30px] px-2.5 rounded-[7px] border border-[var(--tv-border)] bg-transparent hover:bg-[var(--tv-bg-hover)] text-[11.5px] font-medium text-[var(--tv-text-secondary)] hover:text-[var(--tv-text-primary)] flex items-center justify-between transition-colors cursor-pointer"
                >
                  <span>Auto Fib</span>
                  <span className="text-[10px] font-mono text-[var(--tv-text-muted)]">/fib</span>
                </button>
                <button
                  type="button"
                  onClick={toggleSmcOverlay}
                  className={`h-[30px] px-2.5 rounded-[7px] border text-[11.5px] font-medium flex items-center justify-between transition-colors cursor-pointer ${
                    showSmcOverlay
                      ? 'border-[var(--tv-border-strong)] bg-[var(--tv-bg-active)] text-[var(--tv-text-primary)]'
                      : 'border-[var(--tv-border)] bg-transparent hover:bg-[var(--tv-bg-hover)] text-[var(--tv-text-secondary)] hover:text-[var(--tv-text-primary)]'
                  }`}
                >
                  <span>SMC Zones</span>
                  <span
                    className={`w-[5px] h-[5px] rounded-full ${
                      showSmcOverlay ? 'bg-[var(--tv-bull)]' : 'bg-[var(--tv-border-strong)]'
                    }`}
                  />
                </button>
                <button
                  type="button"
                  onClick={toggleVolumeProfile}
                  className={`h-[30px] px-2.5 rounded-[7px] border text-[11.5px] font-medium flex items-center justify-between transition-colors cursor-pointer ${
                    showVolumeProfile
                      ? 'border-[var(--tv-border-strong)] bg-[var(--tv-bg-active)] text-[var(--tv-text-primary)]'
                      : 'border-[var(--tv-border)] bg-transparent hover:bg-[var(--tv-bg-hover)] text-[var(--tv-text-secondary)] hover:text-[var(--tv-text-primary)]'
                  }`}
                >
                  <span>Vol Profile</span>
                  <span
                    className={`w-[5px] h-[5px] rounded-full ${
                      showVolumeProfile
                        ? 'bg-[var(--tv-text-primary)]'
                        : 'bg-[var(--tv-border-strong)]'
                    }`}
                  />
                </button>
                <button
                  type="button"
                  onClick={toggleSessionsOverlay}
                  className={`h-[30px] px-2.5 rounded-[7px] border text-[11.5px] font-medium flex items-center justify-between transition-colors cursor-pointer ${
                    showSessionsOverlay
                      ? 'border-[var(--tv-border-strong)] bg-[var(--tv-bg-active)] text-[var(--tv-text-primary)]'
                      : 'border-[var(--tv-border)] bg-transparent hover:bg-[var(--tv-bg-hover)] text-[var(--tv-text-secondary)] hover:text-[var(--tv-text-primary)]'
                  }`}
                >
                  <span>Sessions</span>
                  <span
                    className={`w-[5px] h-[5px] rounded-full ${
                      showSessionsOverlay
                        ? 'bg-[var(--tv-accent)]'
                        : 'bg-[var(--tv-border-strong)]'
                    }`}
                  />
                </button>
                <button
                  type="button"
                  disabled={loading}
                  onClick={() =>
                    void runAgentMission(
                      `Run AI.FORECAST for ${symbol} (${timeframe}) with a 12-bar horizon and overlay the projection bands on the chart.`,
                    )
                  }
                  className="h-[30px] px-2.5 rounded-[7px] border border-[var(--tv-border)] bg-transparent hover:bg-[var(--tv-bg-hover)] text-[11.5px] font-medium text-[var(--tv-text-secondary)] hover:text-[var(--tv-text-primary)] flex items-center justify-between transition-colors disabled:opacity-45 cursor-pointer"
                >
                  <span>AI Forecast</span>
                  <ArrowRight className="w-3 h-3 text-[var(--tv-text-muted)]" />
                </button>
              </div>
              <div className="pt-1 text-[10.5px] text-[var(--tv-text-muted)] flex items-center gap-2 font-mono">
                <span>/regime</span>
                <span>·</span>
                <span>/scan</span>
                <span>·</span>
                <span>/sr</span>
                <span>·</span>
                <span>/help</span>
              </div>
            </div>
          </div>
        ) : (
          aiMessages.map((m) => {
            const meta = stepMetaById[m.id];
            const steps = meta?.steps ?? [];
            const actions = m.chartActions ?? [];
            const failovers = meta?.failovers ?? [];
            const msgPendingActions = (meta?.pendingActionIds ?? [])
              .map((id) => actionsById[id])
              .filter((a): a is PendingAgentAction => Boolean(a));

            return (
              <div
                key={m.id}
                className={
                  m.role === 'user'
                    ? 'ml-6 px-3 py-2.5 rounded-[8px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)]'
                    : 'px-1 py-1'
                }
              >
                <div className="flex items-center justify-between gap-2 text-[10.5px] text-[var(--tv-text-muted)] mb-1.5">
                  <span className="font-semibold text-[var(--tv-text-secondary)] truncate">
                    {m.role === 'user' ? 'You' : m.modelLabel || 'AI Agent'}
                  </span>
                  <span className="shrink-0 font-mono tabular-nums text-[10px]">
                    {m.symbol} · {m.timeframe}
                    {meta?.durationMs ? ` · ${(meta.durationMs / 1000).toFixed(1)}s` : ''}
                  </span>
                </div>

                {/* Automatic Failover Pill(s) */}
                {m.role === 'assistant' && failovers.length > 0 && (
                  <div className="mb-2 flex flex-wrap gap-1.5">
                    {failovers.map((fo, idx) => (
                      <span
                        key={`${fo.fromProvider}-${fo.toProvider}-${idx}`}
                        data-testid="agent-failover-pill"
                        title={fo.reason}
                        className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[5px] border border-[var(--tv-border-strong)] bg-[var(--tv-bg-elevated)] text-[10.5px] font-mono text-[var(--tv-text-secondary)]"
                      >
                        <RefreshCw className="w-2.5 h-2.5 text-[var(--tv-text-muted)]" />
                        <span>
                          Failover: {formatProviderName(fo.fromProvider)} -&gt;{' '}
                          {formatProviderName(fo.toProvider)}
                        </span>
                      </span>
                    ))}
                  </div>
                )}

                {/* Live Tool Execution Trace */}
                {m.role === 'assistant' && steps.length > 0 && (
                  <details
                    className="mb-2.5 rounded-[6px] border border-[var(--tv-border)] bg-[var(--tv-bg-elevated)]/55 text-[11px]"
                    data-testid="agent-tool-trace"
                  >
                    <summary className="px-2.5 py-1.5 cursor-pointer flex items-center justify-between gap-2 text-[var(--tv-text-secondary)] select-none">
                      <span className="flex items-center gap-1.5 font-medium">
                        <ChevronRight className="w-3 h-3 text-[var(--tv-accent)]" />
                        Executed {steps.length} tool{steps.length === 1 ? '' : 's'}
                      </span>
                      <span className="font-mono text-[10px] text-[var(--tv-text-muted)] tabular-nums">
                        {steps.reduce((s, x) => s + x.durationMs, 0)}ms
                      </span>
                    </summary>
                    <div className="px-2.5 pb-2.5 pt-1.5 flex flex-col gap-1.5 border-t border-[var(--tv-border)]">
                      {steps.map((st) => (
                        <div
                          key={st.id}
                          className="flex items-start justify-between gap-2 text-[10.5px] leading-snug"
                        >
                          <div className="flex items-start gap-1.5 min-w-0">
                            {st.status === 'ok' ? (
                              <CheckCircle2 className="w-3 h-3 text-[var(--tv-bull)] shrink-0 mt-0.5" />
                            ) : (
                              <XCircle className="w-3 h-3 text-[var(--tv-bear)] shrink-0 mt-0.5" />
                            )}
                            <div className="min-w-0">
                              <span className="font-mono text-[var(--tv-text-primary)]">
                                {st.tool}
                              </span>
                              <div className="text-[var(--tv-text-muted)] break-words">
                                {st.resultSummary}
                              </div>
                            </div>
                          </div>
                          <span className="font-mono text-[10px] text-[var(--tv-text-muted)] shrink-0 tabular-nums">
                            {st.durationMs}ms
                          </span>
                        </div>
                      ))}
                    </div>
                  </details>
                )}

                {m.role === 'assistant' ? (
                  <FormattedAgentText text={m.text} />
                ) : (
                  <div className="whitespace-pre-wrap text-[12.5px] text-[var(--tv-text-primary)] leading-relaxed break-words">
                    {m.text}
                  </div>
                )}

                {/* Human-in-the-Loop Confirmation Cards */}
                {m.role === 'assistant' && msgPendingActions.length > 0 && (
                  <div className="mt-3 flex flex-col gap-2">
                    {msgPendingActions.map((act) => (
                      <AgentConfirmationCard
                        key={act.id}
                        action={act}
                        busyState={actionBusyById[act.id] ?? null}
                        resolutionNote={actionNoteById[act.id]}
                        onConfirm={(id) => void handleConfirmAction(id)}
                        onReject={(id) => void handleRejectAction(id)}
                      />
                    ))}
                  </div>
                )}

                {m.role === 'assistant' &&
                  steps.length === 0 &&
                  m.toolCalls &&
                  m.toolCalls.length > 0 && (
                    <div className="mt-2 text-[10.5px] font-mono text-[var(--tv-text-muted)] tabular-nums">
                      {m.toolCalls
                        .map((tc) => `${tc.label} (${tc.durationMs}ms)`)
                        .join(' · ')}
                    </div>
                  )}

                {m.role === 'assistant' && actions.length > 0 && (
                  <div className="mt-2.5 pt-2 border-t border-[var(--tv-border)] flex items-center justify-between gap-2">
                    <span className="text-[11px] text-[var(--tv-text-muted)] truncate">
                      Applied {actions.length} terminal action
                      {actions.length === 1 ? '' : 's'}
                    </span>
                    <button
                      type="button"
                      onClick={() => void executeAIChartActions(actions)}
                      className="px-2 py-0.5 rounded-[5px] bg-[var(--tv-bg-elevated)] hover:bg-[var(--tv-bg-hover)] border border-[var(--tv-border)] text-[11px] text-[var(--tv-text-primary)] flex items-center gap-1 shrink-0 cursor-pointer transition-colors"
                    >
                      <Wand2 className="w-3 h-3 text-[var(--tv-accent)]" />
                      Re-apply
                    </button>
                  </div>
                )}
              </div>
            );
          })
        )}

        {/* Active Live Stream View */}
        {loading && (
          <div className="flex flex-col gap-2.5">
            {liveFailovers.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {liveFailovers.map((fo, idx) => (
                  <span
                    key={`live-fo-${idx}`}
                    data-testid="agent-failover-pill"
                    title={fo.reason}
                    className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[5px] border border-[var(--tv-border-strong)] bg-[var(--tv-bg-elevated)] text-[10.5px] font-mono text-[var(--tv-text-secondary)]"
                  >
                    <RefreshCw className="w-2.5 h-2.5 text-[var(--tv-text-muted)]" />
                    <span>
                      Failover: {formatProviderName(fo.fromProvider)} -&gt;{' '}
                      {formatProviderName(fo.toProvider)}
                    </span>
                  </span>
                ))}
              </div>
            )}

            {liveSteps.length > 0 && (
              <div className="rounded-[6px] border border-[var(--tv-border)] bg-[var(--tv-bg-elevated)]/55 px-2.5 py-2 flex flex-col gap-1 text-[10.5px]">
                {liveSteps.map((st) => (
                  <div key={st.id} className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 min-w-0 truncate">
                      {st.status === 'ok' ? (
                        <CheckCircle2 className="w-3 h-3 text-[var(--tv-bull)] shrink-0" />
                      ) : (
                        <XCircle className="w-3 h-3 text-[var(--tv-bear)] shrink-0" />
                      )}
                      <span className="font-mono text-[var(--tv-text-primary)] truncate">
                        {st.tool}
                      </span>
                    </span>
                    <span className="font-mono text-[10px] text-[var(--tv-text-muted)] tabular-nums shrink-0">
                      {st.durationMs}ms
                    </span>
                  </div>
                ))}
              </div>
            )}

            {streamingText && (
              <div data-testid="agent-streaming-output" className="px-1">
                <FormattedAgentText text={streamingText} />
              </div>
            )}

            {liveActionIds.length > 0 && (
              <div className="flex flex-col gap-2">
                {liveActionIds.map((id) => {
                  const act = actionsById[id];
                  if (!act) return null;
                  return (
                    <AgentConfirmationCard
                      key={act.id}
                      action={act}
                      busyState={actionBusyById[act.id] ?? null}
                      resolutionNote={actionNoteById[act.id]}
                      onConfirm={(actionId) => void handleConfirmAction(actionId)}
                      onReject={(actionId) => void handleRejectAction(actionId)}
                    />
                  );
                })}
              </div>
            )}

            <div
              data-testid="agent-loading-indicator"
              className="px-3 py-2.5 rounded-[8px] border border-[var(--tv-border-strong)] bg-[var(--tv-bg-elevated)] text-[12px] text-[var(--tv-text-primary)] flex items-center justify-between gap-2"
            >
              <div className="flex items-center gap-2 min-w-0">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--tv-accent)] shrink-0" />
                <span className="truncate">{activePhase || 'Streaming response…'}</span>
              </div>
              <button
                type="button"
                data-testid="agent-stop-btn"
                onClick={stopAgent}
                className="px-2 py-0.5 rounded-[5px] bg-[var(--tv-bg-panel)] hover:bg-[var(--tv-bg-hover)] border border-[var(--tv-border-strong)] text-[11px] text-[var(--tv-bear)] flex items-center gap-1 shrink-0 cursor-pointer transition-colors"
              >
                <Square className="w-2.5 h-2.5 fill-current" />
                <span>Stop</span>
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Floating Matte Composer + Compact Daily Token Quota Footer */}
      <form
        onSubmit={handleSubmit}
        className="px-3.5 pt-3 pb-2.5 border-t border-[var(--tv-border)] shrink-0 bg-[var(--tv-bg-panel)] flex flex-col gap-2"
      >
        <div
          ref={composerMenusRef}
          className="relative rounded-[10px] border border-[var(--tv-border-strong)] bg-[var(--tv-bg-elevated)] shadow-[var(--tv-specular)] focus-within:border-[var(--tv-text-muted)] transition-colors"
        >
          <textarea
            data-testid="ai-prompt-input"
            aria-label="Ask AI Trading Agent"
            rows={2}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void runAgentMission(prompt);
              }
            }}
            placeholder={`Ask about ${symbol} or instruct a trade plan, backtest, or /scan…`}
            className="w-full px-3 pt-2.5 pb-1.5 bg-transparent text-[12.5px] text-[var(--tv-text-primary)] placeholder:text-[var(--tv-text-muted)] resize-none focus:outline-none leading-relaxed"
          />

          <div className="px-2.5 pb-2 pt-1 flex items-center justify-between gap-1.5">
            <div className="flex items-center gap-1 min-w-0">
              {/* Custom Provider Popover Trigger */}
              <div className="relative">
                <button
                  type="button"
                  data-testid="agent-provider-select"
                  aria-label="Select AI Provider"
                  aria-expanded={providerMenuOpen}
                  onClick={() => {
                    setProviderMenuOpen((v) => !v);
                    setDepthMenuOpen(false);
                    setSessionsMenuOpen(false);
                  }}
                  className="h-[24px] px-2 rounded-[5px] hover:bg-[var(--tv-bg-hover)] text-[11px] font-medium text-[var(--tv-text-secondary)] hover:text-[var(--tv-text-primary)] flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  <span
                    className={`w-[5px] h-[5px] rounded-full shrink-0 ${
                      activeProviderSummary && !activeProviderSummary.configured
                        ? 'bg-[var(--tv-bear)]'
                        : 'bg-[var(--tv-bull)]'
                    }`}
                  />
                  <span>{activeProviderLabel}</span>
                  <ChevronDown className="w-3 h-3 text-[var(--tv-text-muted)]" />
                </button>

                {providerMenuOpen && (
                  <div className="absolute bottom-[30px] left-0 z-50 w-[184px] rounded-[9px] border border-[var(--tv-border-strong)] bg-[var(--tv-bg-elevated)] shadow-[0_16px_44px_rgba(0,0,0,0.5)] py-1 text-[12px]">
                    {PROVIDER_OPTIONS.map((opt) => {
                      const info = agentProviders.find((p) => p.id === opt.id);
                      const isSel = activeAgentProvider === opt.id;
                      const configured = info ? info.configured : opt.id === 'gemini';
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => {
                            void setActiveAgentProvider(opt.id);
                            setProviderMenuOpen(false);
                          }}
                          className={`w-full px-3 py-1.5 flex items-center justify-between hover:bg-[var(--tv-bg-hover)] transition-colors cursor-pointer ${
                            isSel
                              ? 'text-[var(--tv-text-primary)] font-semibold'
                              : 'text-[var(--tv-text-secondary)]'
                          }`}
                        >
                          <span className="flex items-center gap-2">
                            <span
                              className={`w-[5px] h-[5px] rounded-full ${
                                configured
                                  ? 'bg-[var(--tv-bull)]'
                                  : 'bg-[var(--tv-text-muted)]/45'
                              }`}
                            />
                            <span>{opt.label}</span>
                          </span>
                          {isSel && <Check className="w-3 h-3 text-[var(--tv-text-primary)]" />}
                        </button>
                      );
                    })}
                    <div className="my-1 tv-divider-h" />
                    <button
                      type="button"
                      onClick={() => {
                        setProviderMenuOpen(false);
                        openConnectionsModal(activeAgentProvider);
                      }}
                      className="w-full px-3 py-1.5 flex items-center gap-2 text-[11.5px] text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)] hover:bg-[var(--tv-bg-hover)] transition-colors cursor-pointer"
                    >
                      <KeyRound className="w-3 h-3" />
                      <span>Manage API keys…</span>
                    </button>
                  </div>
                )}
              </div>

              {/* Custom Reasoning Depth Trigger */}
              <div className="relative">
                <button
                  type="button"
                  aria-label="Agent reasoning depth"
                  aria-expanded={depthMenuOpen}
                  onClick={() => {
                    setDepthMenuOpen((v) => !v);
                    setProviderMenuOpen(false);
                    setSessionsMenuOpen(false);
                  }}
                  className="h-[24px] px-2 rounded-[5px] hover:bg-[var(--tv-bg-hover)] text-[11px] font-medium text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)] flex items-center gap-1 transition-colors cursor-pointer"
                >
                  <span>{depthLabel}</span>
                  <ChevronDown className="w-3 h-3 opacity-75" />
                </button>

                {depthMenuOpen && (
                  <div className="absolute bottom-[30px] left-0 z-50 w-[132px] rounded-[9px] border border-[var(--tv-border-strong)] bg-[var(--tv-bg-elevated)] shadow-[0_16px_44px_rgba(0,0,0,0.5)] py-1 text-[12px]">
                    {(
                      [
                        ['LOW', 'Fast'],
                        ['MEDIUM', 'Balanced'],
                        ['HIGH', 'Deep'],
                      ] as const
                    ).map(([lvl, label]) => (
                      <button
                        key={lvl}
                        type="button"
                        onClick={() => {
                          setThinkingLevel(lvl);
                          setDepthMenuOpen(false);
                        }}
                        className={`w-full px-3 py-1.5 flex items-center justify-between hover:bg-[var(--tv-bg-hover)] transition-colors cursor-pointer ${
                          thinkingLevel === lvl
                            ? 'text-[var(--tv-text-primary)] font-semibold'
                            : 'text-[var(--tv-text-secondary)]'
                        }`}
                      >
                        <span>{label}</span>
                        {thinkingLevel === lvl && <Check className="w-3 h-3" />}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Monochrome Luxury Circular Send / Stop Button */}
            {loading ? (
              <button
                type="button"
                aria-label="Stop streaming"
                title="Stop agent stream"
                onClick={stopAgent}
                className="w-[28px] h-[28px] rounded-full border border-[var(--tv-border-strong)] bg-[var(--tv-bg-panel)] hover:bg-[var(--tv-bg-hover)] text-[var(--tv-bear)] flex items-center justify-center shrink-0 transition-all cursor-pointer"
              >
                <Square className="w-3 h-3 fill-current" />
              </button>
            ) : (
              <button
                type="submit"
                data-testid="ai-send-btn"
                disabled={!prompt.trim()}
                aria-label="Run Agent"
                className="w-[28px] h-[28px] rounded-full bg-[var(--tv-cta-bg)] hover:bg-[var(--tv-cta-hover)] disabled:opacity-25 text-[var(--tv-cta-text)] flex items-center justify-center shrink-0 transition-all cursor-pointer"
              >
                <ArrowUp className="w-3.5 h-3.5" strokeWidth={2.2} />
              </button>
            )}
          </div>
        </div>

        {/* Compact Daily Token Quota Indicator */}
        {quota && (
          <div
            data-testid="agent-quota-indicator"
            title={`Daily quota: ${quota.tokensUsedToday.toLocaleString()} / ${quota.dailyTokenQuota.toLocaleString()} tokens (${quota.tokensRemaining.toLocaleString()} remaining) · Resets ${quota.resetsAt}`}
            className="px-1 flex items-center justify-between gap-2 text-[10.5px] font-mono tabular-nums text-[var(--tv-text-muted)]"
          >
            <div className="flex items-center gap-2 min-w-0">
              <span className="truncate">
                Quota:{' '}
                <span
                  className={
                    quotaPct >= 95
                      ? 'text-[var(--tv-bear)] font-semibold'
                      : 'text-[var(--tv-text-secondary)]'
                  }
                >
                  {formatTokenCount(quota.tokensUsedToday)}
                </span>{' '}
                / {formatTokenCount(quota.dailyTokenQuota)} ·{' '}
                <span className="text-[var(--tv-text-secondary)]">
                  {formatCostUsd(quota.estimatedCostUsdToday)}
                </span>
              </span>
            </div>
            <div className="w-[46px] h-[4px] rounded-full bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] overflow-hidden shrink-0">
              <div
                className={`h-full transition-all ${
                  quotaPct >= 95 ? 'bg-[var(--tv-bear)]' : 'bg-[var(--tv-text-secondary)]'
                }`}
                style={{ width: `${quotaPct}%` }}
              />
            </div>
          </div>
        )}
      </form>
    </div>
  );
}
