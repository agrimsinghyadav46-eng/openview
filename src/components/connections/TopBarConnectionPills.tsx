import { Sparkles } from 'lucide-react';
import { useWorkspaceStore } from '../../state/workspaceStore';
import { AccountMenuPill } from '../auth/AccountMenuPill';

const PROVIDER_SHORT_LABELS: Record<string, string> = {
  gemini: 'Gemini',
  claude: 'Claude',
  openai: 'ChatGPT',
  groq: 'Groq',
  opencode: 'OpenCode',
};

export function TopBarConnectionPills() {
  const activeRightTab = useWorkspaceStore((s) => s.activeRightTab);
  const toggleRightTab = useWorkspaceStore((s) => s.toggleRightTab);
  const openConnectionsModal = useWorkspaceStore((s) => s.openConnectionsModal);
  const setActiveBottomTab = useWorkspaceStore((s) => s.setActiveBottomTab);
  const paperAccount = useWorkspaceStore((s) => s.paperAccount);
  const forwardTestActive = useWorkspaceStore((s) => s.forwardTestActive);
  const activeAgentProvider = useWorkspaceStore((s) => s.activeAgentProvider);
  const agentProviders = useWorkspaceStore((s) => s.agentProviders);

  const equity = paperAccount?.equity ?? 100_000;
  const pnl = paperAccount ? paperAccount.realizedPnl + paperAccount.unrealizedPnl : 0;
  const providerLabel = PROVIDER_SHORT_LABELS[activeAgentProvider] ?? 'Gemini';
  const activeInfo = agentProviders.find((p) => p.id === activeAgentProvider);
  const isConfigured = activeInfo ? activeInfo.configured : true;

  return (
    <div className="flex items-center gap-2 shrink-0">
      {/* Clean Tabular Paper Equity Readout */}
      <button
        type="button"
        data-testid="topbar-paper-equity-btn"
        aria-label="Open Paper Forward-Test Account"
        title="Paper Account Equity"
        onClick={() => setActiveBottomTab('forward_test')}
        className={`h-[30px] px-2 rounded-[6px] flex items-center gap-1.5 text-[12px] font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
          forwardTestActive
            ? 'text-[var(--tv-bull)] bg-[var(--tv-bull)]/10'
            : 'text-[var(--tv-text-primary)] hover:bg-[var(--tv-bg-hover)]'
        }`}
      >
        <span className="font-mono tabular-nums font-semibold tracking-tight">
          ${equity.toLocaleString(undefined, { maximumFractionDigits: 0 })}
        </span>
        {pnl !== 0 && (
          <span
            className={`hidden xl:inline font-mono tabular-nums text-[11px] ${
              pnl >= 0 ? 'text-[var(--tv-bull)]' : 'text-[var(--tv-bear)]'
            }`}
          >
            {pnl >= 0 ? '+' : ''}
            {pnl.toFixed(0)}
          </span>
        )}
      </button>

      {/* Understated Provider Selector Trigger */}
      <button
        type="button"
        data-testid="connections-trigger"
        aria-label="Configure AI Providers and OpenCode"
        title="Configure Gemini, Claude, ChatGPT, Groq API keys or OpenCode"
        onClick={() => openConnectionsModal(activeAgentProvider)}
        className="h-[30px] px-2.5 rounded-[6px] border border-[var(--tv-border)] bg-[var(--tv-bg-elevated)] hover:bg-[var(--tv-bg-hover)] hover:border-[var(--tv-border-strong)] flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--tv-text-secondary)] hover:text-[var(--tv-text-primary)] whitespace-nowrap shrink-0 transition-colors cursor-pointer"
      >
        <span
          className={`w-[5px] h-[5px] rounded-full shrink-0 ${
            isConfigured ? 'bg-[var(--tv-bull)]' : 'bg-[var(--tv-accent)]'
          }`}
        />
        <span className="hidden xl:inline">{providerLabel}</span>
      </button>

      {/* Monochrome Luxury Primary Focal Trigger */}
      <button
        type="button"
        data-testid="topbar-agent-btn"
        aria-label="Toggle AI Trading Agent"
        title="Toggle Autonomous AI Trading Agent"
        onClick={() => toggleRightTab('ai')}
        className={`h-[30px] px-3 rounded-[6px] flex items-center gap-1.5 text-[12px] font-semibold tracking-[-0.01em] whitespace-nowrap shrink-0 transition-all cursor-pointer ${
          activeRightTab === 'ai'
            ? 'bg-[var(--tv-cta-bg)] text-[var(--tv-cta-text)] hover:bg-[var(--tv-cta-hover)] shadow-sm'
            : 'bg-[var(--tv-bg-elevated)] border border-[var(--tv-border-strong)] text-[var(--tv-text-primary)] hover:bg-[var(--tv-bg-hover)]'
        }`}
      >
        <Sparkles className="w-3.5 h-3.5 shrink-0" strokeWidth={1.75} />
        <span className="hidden sm:inline">Agent</span>
      </button>

      {/* Compact Institutional Account Menu */}
      <AccountMenuPill />
    </div>
  );
}
