import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Bot,
  Briefcase,
  CheckCircle2,
  Database,
  Globe,
  KeyRound,
  Lock,
  Plug,
  Radio,
  RefreshCw,
  ShieldCheck,
  Terminal,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import type { AgentProviderId, AgentProviderSummary, ConnectionsTab } from '../../../shared/types';
import {
  ApiError,
  apiClient,
  type ProviderSecretSummary,
  type SecretCategory,
} from '../../lib/apiClient';
import { useWorkspaceStore } from '../../state/workspaceStore';

type VaultSection = 'ai' | 'market_data' | 'broker' | 'webhook' | 'engine';

const PROVIDER_TABS: Array<{ id: AgentProviderId; label: string; subtitle: string }> = [
  { id: 'gemini', label: 'Gemini', subtitle: 'Google AI' },
  { id: 'claude', label: 'Claude', subtitle: 'Anthropic' },
  { id: 'openai', label: 'ChatGPT', subtitle: 'OpenAI' },
  { id: 'groq', label: 'Groq', subtitle: 'Groq Cloud' },
  { id: 'opencode', label: 'OpenCode', subtitle: 'HTTPS Server' },
];

const KEY_PLACEHOLDERS: Record<Exclude<AgentProviderId, 'opencode'>, string> = {
  gemini: 'AIza… (optional override — defaults to server GEMINI_API_KEY)',
  claude: 'sk-ant-api03-…',
  openai: 'sk-proj-…',
  groq: 'gsk_…',
};

interface VaultProviderSpec {
  id: string;
  label: string;
  subtitle: string;
  description: string;
  needsApiSecret?: boolean;
  optionalApiSecret?: boolean;
  supportsBaseUrl?: boolean;
  defaultBaseUrlPlaceholder?: string;
  supportsAccountId?: boolean;
  supportsEnvironment?: boolean;
  envOptions?: Array<{ value: string; label: string }>;
  /** One line on what an (optional) API key adds on top of the free keyless feed. */
  keyAdds: string;
  /** Provider's real API key page. */
  keyUrl: string;
}

/** Binance testnet has its own key page; shown when the Testnet environment is selected. */
const BINANCE_TESTNET_KEY = {
  keyAdds: 'Lets you paper-trade orders on Binance testnet with test funds.',
  keyUrl: 'https://testnet.binance.vision/',
};

function resolveKeyInfo(spec: VaultProviderSpec, category: string, env: string) {
  return spec.id === 'binance' && category === 'broker' && env === 'testnet' ? BINANCE_TESTNET_KEY : spec;
}

const MARKET_DATA_PROVIDERS: readonly VaultProviderSpec[] = [
  {
    id: 'alpaca',
    label: 'Alpaca',
    subtitle: 'US Equities & Crypto',
    description: 'Real-time IEX/SIP equities bars, trades, and crypto market data streams.',
    needsApiSecret: true,
    supportsBaseUrl: true,
    defaultBaseUrlPlaceholder: 'https://data.alpaca.markets',
    keyAdds: 'Adds real-time (not delayed) US stock and ETF quotes.',
    keyUrl: 'https://app.alpaca.markets/signup',
  },
  {
    id: 'polygon',
    label: 'Polygon.io',
    subtitle: 'Equities, FX & Options',
    description: 'High-resolution institutional aggregates, snapshots, and multi-asset reference data.',
    keyAdds: 'Adds real-time stocks, indices and forex with deeper history.',
    keyUrl: 'https://polygon.io/dashboard/api-keys',
  },
  {
    id: 'twelvedata',
    label: 'Twelve Data',
    subtitle: 'Global Stocks & FX',
    description: 'Global equities, forex pairs, ETFs, and indices time-series feed.',
    keyAdds: 'Adds faster forex, metals and global stock data.',
    keyUrl: 'https://twelvedata.com/account/api-keys',
  },
  {
    id: 'finnhub',
    label: 'Finnhub',
    subtitle: 'Real-Time Quotes & News',
    description: 'WebSocket equity quotes, corporate fundamentals, and earnings telemetry.',
    keyAdds: 'Adds real-time stock quotes by WebSocket.',
    keyUrl: 'https://finnhub.io/dashboard',
  },
  {
    id: 'oanda',
    label: 'OANDA',
    subtitle: 'Institutional FX & Metals',
    description: 'OANDA v20 live FX and precious metals pricing stream.',
    keyAdds: 'Adds real-time forex and spot metals prices.',
    keyUrl: 'https://www.oanda.com/account/tpa/personal_token',
    supportsAccountId: true,
    supportsEnvironment: true,
    envOptions: [
      { value: 'practice', label: 'Practice (fxPractice)' },
      { value: 'live', label: 'Live (fxTrade)' },
    ],
  },
  {
    id: 'binance',
    label: 'Binance',
    subtitle: 'Crypto Spot & Futures',
    description: 'Authenticated Binance REST & WebSocket market feeds for higher rate limits.',
    optionalApiSecret: true,
    keyAdds: 'Adds higher rate limits on Binance crypto data.',
    keyUrl: 'https://www.binance.com/en/my/settings/api-management',
  },
];

const BROKER_PROVIDERS: readonly VaultProviderSpec[] = [
  {
    id: 'alpaca',
    label: 'Alpaca Broker',
    subtitle: 'Paper & Live Equities',
    description: 'Direct order routing, bracket orders, and real-time account reconciliation.',
    needsApiSecret: true,
    supportsBaseUrl: true,
    defaultBaseUrlPlaceholder: 'https://paper-api.alpaca.markets',
    keyAdds: 'Lets you place paper or live stock orders through Alpaca.',
    keyUrl: 'https://app.alpaca.markets/signup',
    supportsEnvironment: true,
    envOptions: [
      { value: 'paper', label: 'Paper Trading' },
      { value: 'live', label: 'Live Brokerage' },
    ],
  },
  {
    id: 'ibkr',
    label: 'Interactive Brokers',
    subtitle: 'Client Portal Gateway',
    description: 'Multi-asset institutional execution via an HTTPS Client Portal Gateway.',
    supportsBaseUrl: true,
    defaultBaseUrlPlaceholder: 'https://ibkr-gateway.your-domain.com',
    keyAdds: 'Lets you route orders to your Interactive Brokers account.',
    keyUrl: 'https://www.interactivebrokers.com/campus/ibkr-api-page/webapi-doc/',
    supportsAccountId: true,
    supportsEnvironment: true,
    envOptions: [
      { value: 'paper', label: 'Paper Account' },
      { value: 'live', label: 'Live Account' },
    ],
  },
  {
    id: 'binance',
    label: 'Binance Exchange',
    subtitle: 'Spot & Futures Execution',
    description: 'Signed order submission and position sync for Spot and USDT-M Futures.',
    keyAdds: 'Lets you place Binance Spot and Futures orders.',
    keyUrl: 'https://www.binance.com/en/my/settings/api-management',
    needsApiSecret: true,
    supportsEnvironment: true,
    envOptions: [
      { value: 'testnet', label: 'Testnet' },
      { value: 'live', label: 'Live Exchange' },
    ],
  },
];

const WEBHOOK_PRESETS = [
  { id: 'custom_webhook', label: 'Custom HTTPS Webhook' },
  { id: 'discord', label: 'Discord Webhook' },
  { id: 'slack', label: 'Slack Incoming Webhook' },
  { id: 'telegram', label: 'Telegram Bot Bridge' },
] as const;

const AGENT_TOOLS = [
  { name: 'get_market_analysis', desc: 'Live OHLCV + EMA/RSI/ADX/ATR/VWAP/SMC/VP telemetry' },
  { name: 'scan_watchlist', desc: 'Multi-factor quant scan & conviction ranking' },
  { name: 'compile_and_backtest_strategy', desc: 'Zero-lookahead compiler + up to 40K-bar backtest' },
  { name: 'optimize_strategy_parameters', desc: 'Grid parameter sweep ranked by Sharpe / PF' },
  { name: 'control_chart', desc: 'Symbol, timeframe, chart style, indicators & overlays' },
  { name: 'draw_chart_annotations', desc: 'Clustered S/R, Swing Fib & 3-anchor Risk Positions' },
  { name: 'paper_trade_action', desc: 'Bracketed orders, Risk Firewall & Kill Switch' },
  { name: 'deploy_forward_bot', desc: 'Autonomous live forward-test paper bot deployment' },
  { name: 'create_price_alert', desc: 'Live tick-monitored crossing alerts' },
  { name: 'run_analytics_sql', desc: 'AI.FORECAST projection bands & anomaly detection' },
];

function isProviderTab(tab: ConnectionsTab): tab is AgentProviderId {
  return (
    tab === 'gemini' ||
    tab === 'claude' ||
    tab === 'openai' ||
    tab === 'groq' ||
    tab === 'opencode'
  );
}

export function ConnectionsModal() {
  const open = useWorkspaceStore((s) => s.connectionsModalOpen);
  const close = useWorkspaceStore((s) => s.closeConnectionsModal);
  const connectionsTab = useWorkspaceStore((s) => s.connectionsTab);
  const setConnectionsTab = useWorkspaceStore((s) => s.setConnectionsTab);
  const activeAgentProvider = useWorkspaceStore((s) => s.activeAgentProvider);
  const agentProviders = useWorkspaceStore((s) => s.agentProviders);
  const refreshAgentProviders = useWorkspaceStore((s) => s.refreshAgentProviders);
  const streamStatus = useWorkspaceStore((s) => s.streamStatus);
  const barsSource = useWorkspaceStore((s) => s.barsSource);
  const paperAccount = useWorkspaceStore((s) => s.paperAccount);

  const [section, setSection] = useState<VaultSection>('ai');

  // Sync top section when opened specifically on 'engine' or an AI provider
  useEffect(() => {
    if (!open) return;
    if (connectionsTab === 'engine') {
      setSection('engine');
    } else if (isProviderTab(connectionsTab)) {
      setSection('ai');
    }
  }, [open, connectionsTab]);

  const selectedAiTab: AgentProviderId = isProviderTab(connectionsTab)
    ? connectionsTab
    : activeAgentProvider;

  const currentProvider: AgentProviderSummary | undefined = useMemo(
    () => agentProviders.find((p) => p.id === selectedAiTab),
    [agentProviders, selectedAiTab],
  );

  // AI provider form state
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [modelInput, setModelInput] = useState('');
  const [serverUrlInput, setServerUrlInput] = useState('');
  const [authModeInput, setAuthModeInput] = useState<'none' | 'bearer' | 'basic'>('none');
  const [usernameInput, setUsernameInput] = useState('opencode');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  // Encrypted Secrets Vault state (market_data, broker, webhook)
  const [secrets, setSecrets] = useState<ProviderSecretSummary[]>([]);
  const [loadingSecrets, setLoadingSecrets] = useState(false);
  const [selectedMarketFeedId, setSelectedMarketFeedId] = useState<string>(MARKET_DATA_PROVIDERS[0].id);
  const [selectedBrokerId, setSelectedBrokerId] = useState<string>(BROKER_PROVIDERS[0].id);
  const [vaultApiKey, setVaultApiKey] = useState('');
  const [vaultApiSecret, setVaultApiSecret] = useState('');
  const [vaultBaseUrl, setVaultBaseUrl] = useState('');
  const [vaultAccountId, setVaultAccountId] = useState('');
  const [vaultEnv, setVaultEnv] = useState('paper');
  const [vaultSaving, setVaultSaving] = useState(false);
  const [vaultDeletingId, setVaultDeletingId] = useState<string | null>(null);
  const [vaultFeedback, setVaultFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  // Webhook creation form state
  const [webhookProviderId, setWebhookProviderId] = useState<string>('custom_webhook');
  const [webhookLabel, setWebhookLabel] = useState('');
  const [webhookUrlInput, setWebhookUrlInput] = useState('');
  const [webhookSecretInput, setWebhookSecretInput] = useState('');

  const refreshSecrets = useCallback(async () => {
    setLoadingSecrets(true);
    try {
      const res = await apiClient.getSecrets();
      if (res.ok) {
        setSecrets(res.secrets);
      }
    } catch {
      // Keep existing list on transient error
    } finally {
      setLoadingSecrets(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void refreshAgentProviders();
    void refreshSecrets();
  }, [open, refreshAgentProviders, refreshSecrets]);

  useEffect(() => {
    if (!open || section !== 'ai') return;
    setApiKeyInput('');
    setFeedback(null);
    if (currentProvider) {
      setModelInput(currentProvider.model);
      if (currentProvider.id === 'opencode') {
        setServerUrlInput(currentProvider.serverUrl ?? '');
        setAuthModeInput(currentProvider.authMode ?? 'none');
        setUsernameInput(currentProvider.username ?? 'opencode');
      }
    }
  }, [
    open,
    section,
    selectedAiTab,
    currentProvider?.id,
    currentProvider?.model,
    currentProvider?.serverUrl,
    currentProvider?.authMode,
    currentProvider?.username,
  ]);

  const marketSecrets = useMemo(
    () => secrets.filter((s) => s.category === 'market_data'),
    [secrets],
  );
  const brokerSecrets = useMemo(
    () => secrets.filter((s) => s.category === 'broker'),
    [secrets],
  );
  const webhookSecrets = useMemo(
    () => secrets.filter((s) => s.category === 'webhook'),
    [secrets],
  );

  const activeVaultSpec: VaultProviderSpec | undefined = useMemo(() => {
    if (section === 'market_data') {
      return MARKET_DATA_PROVIDERS.find((p) => p.id === selectedMarketFeedId);
    }
    if (section === 'broker') {
      return BROKER_PROVIDERS.find((p) => p.id === selectedBrokerId);
    }
    return undefined;
  }, [section, selectedMarketFeedId, selectedBrokerId]);

  const activeVaultSecret: ProviderSecretSummary | undefined = useMemo(() => {
    if (section === 'market_data') {
      return marketSecrets.find((s) => s.providerId === selectedMarketFeedId);
    }
    if (section === 'broker') {
      return brokerSecrets.find((s) => s.providerId === selectedBrokerId);
    }
    return undefined;
  }, [section, marketSecrets, brokerSecrets, selectedMarketFeedId, selectedBrokerId]);

  // Reset non-secret vault form inputs whenever provider or section changes (never populate raw secrets!)
  useEffect(() => {
    if (!open) return;
    setVaultApiKey('');
    setVaultApiSecret('');
    setVaultFeedback(null);
    if (section === 'market_data' || section === 'broker') {
      setVaultBaseUrl(activeVaultSecret?.baseUrl ?? '');
      const cfg = activeVaultSecret?.config ?? {};
      setVaultAccountId(typeof cfg.accountId === 'string' ? cfg.accountId : '');
      const defaultEnv = activeVaultSpec?.envOptions?.[0]?.value ?? 'paper';
      setVaultEnv(typeof cfg.environment === 'string' ? cfg.environment : defaultEnv);
    }
  }, [
    open,
    section,
    selectedMarketFeedId,
    selectedBrokerId,
    activeVaultSecret?.id,
    activeVaultSecret?.baseUrl,
    activeVaultSecret?.updatedAt,
    activeVaultSpec,
  ]);

  if (!open) return null;

  const handleSaveProvider = async (setActive: boolean) => {
    setSaving(true);
    setFeedback(null);
    try {
      const payload =
        selectedAiTab === 'opencode'
          ? {
              provider: 'opencode' as const,
              serverUrl: serverUrlInput.trim(),
              authMode: authModeInput,
              username: usernameInput.trim() || 'opencode',
              ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
              model: modelInput.trim() || 'auto',
              setActive,
            }
          : {
              provider: selectedAiTab,
              ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
              model: modelInput.trim() || undefined,
              setActive,
            };

      const res = await apiClient.updateAgentProvider(payload);
      await Promise.all([refreshAgentProviders(), refreshSecrets()]);
      setApiKeyInput('');
      const updated = res.providers.find((p) => p.id === selectedAiTab);
      setFeedback({
        ok: true,
        text: setActive
          ? `${updated?.label ?? selectedAiTab} encrypted with AES-256-GCM and set as active AI Agent.`
          : `${updated?.label ?? selectedAiTab} encrypted and saved in your vault.`,
      });
    } catch (err) {
      setFeedback({
        ok: false,
        text:
          err instanceof ApiError
            ? err.message
            : err instanceof Error
              ? err.message
              : 'Failed to save provider configuration.',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleTestProvider = async () => {
    setTesting(true);
    setFeedback(null);
    try {
      const hasDraftChanges =
        apiKeyInput.trim().length > 0 ||
        (selectedAiTab === 'opencode' &&
          serverUrlInput.trim() !== (currentProvider?.serverUrl ?? '')) ||
        (modelInput.trim() && modelInput.trim() !== (currentProvider?.model ?? ''));

      if (hasDraftChanges) {
        await apiClient.updateAgentProvider(
          selectedAiTab === 'opencode'
            ? {
                provider: 'opencode',
                serverUrl: serverUrlInput.trim(),
                authMode: authModeInput,
                username: usernameInput.trim() || 'opencode',
                ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
                model: modelInput.trim() || 'auto',
              }
            : {
                provider: selectedAiTab,
                ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
                model: modelInput.trim() || undefined,
              },
        );
        setApiKeyInput('');
        await Promise.all([refreshAgentProviders(), refreshSecrets()]);
      }

      const res = await apiClient.testAgentProvider(selectedAiTab);
      setFeedback({ ok: res.ok, text: res.message });
    } catch (err) {
      setFeedback({
        ok: false,
        text:
          err instanceof ApiError
            ? err.message
            : err instanceof Error
              ? err.message
              : 'Connection test failed.',
      });
    } finally {
      setTesting(false);
    }
  };

  const handleClearKey = async () => {
    setClearing(true);
    setFeedback(null);
    try {
      await apiClient.clearAgentProviderKey(selectedAiTab);
      await Promise.all([refreshAgentProviders(), refreshSecrets()]);
      setApiKeyInput('');
      if (selectedAiTab === 'opencode') setServerUrlInput('');
      setFeedback({
        ok: true,
        text:
          selectedAiTab === 'gemini'
            ? 'Cleared custom encrypted Gemini key (reverted to server environment key if set).'
            : `Removed encrypted credentials for ${currentProvider?.label ?? selectedAiTab}.`,
      });
    } catch (err) {
      setFeedback({
        ok: false,
        text: err instanceof Error ? err.message : 'Failed to clear credentials.',
      });
    } finally {
      setClearing(false);
    }
  };

  const handleSaveVaultCredential = async (category: Extract<SecretCategory, 'market_data' | 'broker'>) => {
    if (!activeVaultSpec) return;
    setVaultSaving(true);
    setVaultFeedback(null);

    const trimmedKey = vaultApiKey.trim();
    const trimmedSecret = vaultApiSecret.trim();
    const trimmedBaseUrl = vaultBaseUrl.trim();
    const trimmedAccountId = vaultAccountId.trim();

    if (!activeVaultSecret && !trimmedKey && !trimmedSecret) {
      setVaultFeedback({
        ok: false,
        text: `Enter an API key for ${activeVaultSpec.label} before saving.`,
      });
      setVaultSaving(false);
      return;
    }

    try {
      const configPatch: Record<string, unknown> = {};
      if (activeVaultSpec.supportsEnvironment) {
        configPatch.environment = vaultEnv;
      }
      if (activeVaultSpec.supportsAccountId) {
        configPatch.accountId = trimmedAccountId;
      }

      const res = await apiClient.saveSecret({
        providerId: activeVaultSpec.id,
        category,
        ...(trimmedKey ? { apiKey: trimmedKey } : {}),
        ...(trimmedSecret ? { apiSecret: trimmedSecret } : {}),
        ...(activeVaultSpec.supportsBaseUrl ? { baseUrl: trimmedBaseUrl } : {}),
        ...(Object.keys(configPatch).length > 0 ? { config: configPatch } : {}),
        enabled: true,
      });

      // Immediately wipe plaintext credentials from component state
      setVaultApiKey('');
      setVaultApiSecret('');
      await refreshSecrets();

      setVaultFeedback({
        ok: true,
        text: `${activeVaultSpec.label} credentials encrypted with AES-256-GCM${
          res.secret.maskedKey ? ` (${res.secret.maskedKey})` : ''
        }.`,
      });
    } catch (err) {
      setVaultFeedback({
        ok: false,
        text:
          err instanceof ApiError
            ? err.message
            : err instanceof Error
              ? err.message
              : 'Failed to store encrypted credentials.',
      });
    } finally {
      setVaultSaving(false);
    }
  };

  const handleSaveWebhook = async () => {
    const cleanLabel = webhookLabel.trim();
    const cleanUrl = webhookUrlInput.trim();
    const cleanSecret = webhookSecretInput.trim();

    if (!cleanLabel) {
      setVaultFeedback({ ok: false, text: 'Enter a label for this webhook destination.' });
      return;
    }
    if (!cleanUrl) {
      setVaultFeedback({ ok: false, text: 'Enter a public HTTPS webhook endpoint URL.' });
      return;
    }

    setVaultSaving(true);
    setVaultFeedback(null);
    try {
      await apiClient.saveSecret({
        providerId: webhookProviderId,
        category: 'webhook',
        label: cleanLabel,
        baseUrl: cleanUrl,
        ...(cleanSecret ? { apiKey: cleanSecret } : {}),
        enabled: true,
      });

      setWebhookLabel('');
      setWebhookUrlInput('');
      setWebhookSecretInput('');
      await refreshSecrets();
      setVaultFeedback({
        ok: true,
        text: `Webhook "${cleanLabel}" verified and saved to your encrypted vault.`,
      });
    } catch (err) {
      setVaultFeedback({
        ok: false,
        text:
          err instanceof ApiError
            ? err.message
            : err instanceof Error
              ? err.message
              : 'Failed to save webhook destination.',
      });
    } finally {
      setVaultSaving(false);
    }
  };

  const handleDeleteVaultSecret = async (secret: ProviderSecretSummary) => {
    setVaultDeletingId(secret.id);
    setVaultFeedback(null);
    try {
      await apiClient.deleteSecret(secret.id);
      setVaultApiKey('');
      setVaultApiSecret('');
      await refreshSecrets();
      setVaultFeedback({
        ok: true,
        text: `Removed encrypted record "${secret.providerId} · ${secret.label}" from vault.`,
      });
    } catch (err) {
      setVaultFeedback({
        ok: false,
        text:
          err instanceof ApiError
            ? err.message
            : err instanceof Error
              ? err.message
              : 'Failed to delete secret.',
      });
    } finally {
      setVaultDeletingId(null);
    }
  };

  const renderVaultSection = (
    category: Extract<SecretCategory, 'market_data' | 'broker'>,
    specs: readonly VaultProviderSpec[],
    savedList: ProviderSecretSummary[],
    selectedId: string,
    onSelect: (id: string) => void,
  ) => (
    <div className="flex flex-col gap-4">
      {/* Provider Selector Grid */}
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
        {specs.map((spec) => {
          const saved = savedList.find((s) => s.providerId === spec.id);
          const isSelected = selectedId === spec.id;
          const isEncrypted = Boolean(saved?.encrypted || saved?.hasSecret);
          return (
            <button
              key={spec.id}
              type="button"
              data-testid={`vault-provider-${category}-${spec.id}`}
              onClick={() => onSelect(spec.id)}
              className={`p-2.5 rounded-[8px] border text-left transition-colors cursor-pointer ${
                isSelected
                  ? 'border-[var(--tv-border-strong)] bg-[var(--tv-bg-active)]/70'
                  : 'border-[var(--tv-border)] bg-[var(--tv-bg-elevated)]/60 hover:bg-[var(--tv-bg-hover)]'
              }`}
            >
              <div className="flex items-center justify-between gap-1.5">
                <span className="font-semibold text-[12px] text-[var(--tv-text-primary)] truncate">
                  {spec.label}
                </span>
                <span
                  className={`w-[6px] h-[6px] rounded-full shrink-0 ${
                    isEncrypted ? 'bg-[var(--tv-bull)]' : 'bg-[var(--tv-text-muted)]/35'
                  }`}
                />
              </div>
              <div className="text-[10.5px] text-[var(--tv-text-muted)] truncate mt-0.5">
                {spec.subtitle}
              </div>
              <div className="mt-1.5 font-mono text-[10px] truncate">
                {isEncrypted ? (
                  <span className="text-[var(--tv-bull)]">
                    AES-256 · {saved?.maskedKey || 'Encrypted'}
                  </span>
                ) : (
                  <span className="text-[var(--tv-text-muted)]">{category === 'market_data' ? 'Connect (optional)' : 'Connect'}</span>
                )}
              </div>
            </button>
          );
        })}
      </div>

      {/* Selected Provider Credential Form */}
      {activeVaultSpec && (
        <div className="p-4 rounded-[9px] border border-[var(--tv-border)] bg-[var(--tv-bg-elevated)]/45 flex flex-col gap-3.5">
          <div className="flex items-start justify-between gap-4 pb-3 border-b border-[var(--tv-border)]">
            <div className="space-y-0.5">
              <div className="flex items-center gap-2">
                <span className="font-semibold text-[13.5px] text-[var(--tv-text-primary)]">
                  {activeVaultSpec.label}
                </span>
                <span className="text-[11px] text-[var(--tv-text-muted)]">
                  {activeVaultSpec.subtitle}
                </span>
              </div>
              <p className="text-[11.5px] text-[var(--tv-text-secondary)] leading-relaxed">
                {activeVaultSpec.description}
              </p>
              <p
                data-testid={`vault-key-upgrade-${category}-${activeVaultSpec.id}`}
                className="text-[11.5px] text-[var(--tv-text-muted)] leading-relaxed"
              >
                Optional: charts work without a key. {resolveKeyInfo(activeVaultSpec, category, vaultEnv).keyAdds}{' '}
                <a
                  data-testid="vault-get-api-key-link"
                  href={resolveKeyInfo(activeVaultSpec, category, vaultEnv).keyUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-medium text-[var(--tv-accent)] hover:underline"
                >
                  Get API key
                </a>
              </p>
            </div>

            <div className="text-right shrink-0">
              {activeVaultSecret?.encrypted || activeVaultSecret?.hasSecret ? (
                <>
                  <div className="inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--tv-bull)]">
                    <Lock className="w-3 h-3" />
                    <span>AES-256-GCM</span>
                  </div>
                  {activeVaultSecret.maskedKey && (
                    <div
                      data-testid={`vault-masked-${category}-${activeVaultSpec.id}`}
                      className="font-mono text-[10.5px] text-[var(--tv-text-muted)] mt-0.5"
                    >
                      {activeVaultSecret.maskedKey}
                    </div>
                  )}
                </>
              ) : (
                <span className="text-[11px] font-medium text-[var(--tv-text-muted)]">
                  Not configured
                </span>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="vault-api-key-input"
                className="text-[11.5px] font-medium text-[var(--tv-text-secondary)]"
              >
                API Key {activeVaultSpec.id === 'oanda' || activeVaultSpec.id === 'ibkr' ? '/ Token' : ''}
              </label>
              <input
                id="vault-api-key-input"
                data-testid="vault-api-key-input"
                type="password"
                autoComplete="off"
                value={vaultApiKey}
                onChange={(e) => setVaultApiKey(e.target.value)}
                placeholder={
                  activeVaultSecret?.maskedKey
                    ? `Encrypted (${activeVaultSecret.maskedKey}) — enter new key to rotate`
                    : `Paste ${activeVaultSpec.label} API key`
                }
                className="h-[36px] px-3 rounded-[7px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[12px] text-[var(--tv-text-primary)] placeholder:text-[var(--tv-text-muted)] focus:outline-none focus:border-[var(--tv-accent)]"
              />
            </div>

            {(activeVaultSpec.needsApiSecret || activeVaultSpec.optionalApiSecret) && (
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="vault-api-secret-input"
                  className="text-[11.5px] font-medium text-[var(--tv-text-secondary)]"
                >
                  API Secret {activeVaultSpec.optionalApiSecret ? '(Optional)' : ''}
                </label>
                <input
                  id="vault-api-secret-input"
                  data-testid="vault-api-secret-input"
                  type="password"
                  autoComplete="off"
                  value={vaultApiSecret}
                  onChange={(e) => setVaultApiSecret(e.target.value)}
                  placeholder={
                    activeVaultSecret?.hasSecret
                      ? 'Stored encrypted — leave blank to keep'
                      : 'Paste API secret'
                  }
                  className="h-[36px] px-3 rounded-[7px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[12px] text-[var(--tv-text-primary)] placeholder:text-[var(--tv-text-muted)] focus:outline-none focus:border-[var(--tv-accent)]"
                />
              </div>
            )}

            {activeVaultSpec.supportsEnvironment && activeVaultSpec.envOptions && (
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="vault-env-select"
                  className="text-[11.5px] font-medium text-[var(--tv-text-secondary)]"
                >
                  Environment
                </label>
                <select
                  id="vault-env-select"
                  value={vaultEnv}
                  onChange={(e) => setVaultEnv(e.target.value)}
                  className="h-[36px] px-2.5 rounded-[7px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[12px] text-[var(--tv-text-primary)] cursor-pointer focus:outline-none focus:border-[var(--tv-accent)]"
                >
                  {activeVaultSpec.envOptions.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {activeVaultSpec.supportsAccountId && (
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="vault-account-id-input"
                  className="text-[11.5px] font-medium text-[var(--tv-text-secondary)]"
                >
                  Account ID (Optional)
                </label>
                <input
                  id="vault-account-id-input"
                  type="text"
                  value={vaultAccountId}
                  onChange={(e) => setVaultAccountId(e.target.value)}
                  placeholder="e.g. U1234567"
                  className="h-[36px] px-3 rounded-[7px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[12px] font-mono text-[var(--tv-text-primary)] placeholder:text-[var(--tv-text-muted)] focus:outline-none focus:border-[var(--tv-accent)]"
                />
              </div>
            )}

            {activeVaultSpec.supportsBaseUrl && (
              <div className="sm:col-span-2 flex flex-col gap-1.5">
                <label
                  htmlFor="vault-base-url-input"
                  className="text-[11.5px] font-medium text-[var(--tv-text-secondary)]"
                >
                  Optional HTTPS Base URL
                </label>
                <input
                  id="vault-base-url-input"
                  data-testid="vault-base-url-input"
                  type="url"
                  value={vaultBaseUrl}
                  onChange={(e) => setVaultBaseUrl(e.target.value)}
                  placeholder={activeVaultSpec.defaultBaseUrlPlaceholder ?? 'https://api.provider.com'}
                  className="h-[36px] px-3 rounded-[7px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[12px] font-mono text-[var(--tv-text-primary)] placeholder:text-[var(--tv-text-muted)] focus:outline-none focus:border-[var(--tv-accent)]"
                />
              </div>
            )}
          </div>

          {vaultFeedback && (
            <div
              data-testid="vault-feedback-banner"
              className={`px-3.5 py-2.5 rounded-[7px] border text-[12px] flex items-start gap-2 ${
                vaultFeedback.ok
                  ? 'border-[var(--tv-bull)]/40 bg-[var(--tv-bull)]/10 text-[var(--tv-bull)]'
                  : 'border-[var(--tv-bear)]/40 bg-[var(--tv-bear)]/10 text-[var(--tv-bear)]'
              }`}
            >
              {vaultFeedback.ok ? (
                <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
              ) : (
                <XCircle className="w-4 h-4 shrink-0 mt-0.5" />
              )}
              <span className="leading-snug">{vaultFeedback.text}</span>
            </div>
          )}

          <div className="flex items-center justify-between gap-2 pt-2 border-t border-[var(--tv-border)]">
            <button
              type="button"
              data-testid="vault-save-btn"
              disabled={vaultSaving}
              onClick={() => void handleSaveVaultCredential(category)}
              className="h-[34px] px-4 rounded-[7px] bg-[var(--tv-cta-bg)] hover:bg-[var(--tv-cta-hover)] disabled:opacity-45 text-[var(--tv-cta-text)] text-[12px] font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <Lock className="w-3.5 h-3.5" />
              <span>{vaultSaving ? 'Encrypting…' : 'Save Encrypted'}</span>
            </button>

            {activeVaultSecret && (
              <button
                type="button"
                data-testid="vault-delete-btn"
                disabled={vaultDeletingId === activeVaultSecret.id}
                onClick={() => void handleDeleteVaultSecret(activeVaultSecret)}
                className="h-[34px] px-3 rounded-[7px] border border-[var(--tv-bear)]/35 bg-[var(--tv-bear)]/10 hover:bg-[var(--tv-bear)]/18 text-[var(--tv-bear)] text-[11.5px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Delete Credentials</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );

  return (
    <div
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-[3px] flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Connections and Encrypted Credential Vault"
      data-testid="providers-modal"
      onClick={close}
    >
      <div
        className="w-full max-w-[740px] max-h-[88vh] rounded-[12px] border border-[var(--tv-border-strong)] bg-[var(--tv-bg-panel)] shadow-[0_24px_64px_rgba(0,0,0,0.55)] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="px-5 py-4 border-b border-[var(--tv-border)] flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2.5">
            <KeyRound className="w-4 h-4 text-[var(--tv-text-primary)]" />
            <div>
              <h2 className="font-semibold text-[14.5px] tracking-[-0.015em] text-[var(--tv-text-primary)] leading-tight">
                Connections &amp; Encrypted Vault
              </h2>
              <p className="text-[11.5px] text-[var(--tv-text-muted)] mt-0.5">
                Per-user AES-256-GCM credential vault for AI agents, market feeds, brokers &amp; webhooks
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label="Close connections modal"
            onClick={close}
            className="w-7 h-7 rounded-[6px] flex items-center justify-center text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)] hover:bg-[var(--tv-bg-hover)] transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Top Category Switcher */}
        <div className="px-5 py-2.5 border-b border-[var(--tv-border)] bg-[var(--tv-bg-canvas)]/55 flex items-center gap-1.5 overflow-x-auto no-scrollbar shrink-0">
          <button
            type="button"
            data-testid="vault-tab-ai"
            onClick={() => setSection('ai')}
            className={`h-[30px] px-3 rounded-[6px] text-[12px] flex items-center gap-1.5 whitespace-nowrap transition-colors cursor-pointer ${
              section === 'ai'
                ? 'bg-[var(--tv-bg-active)] text-[var(--tv-text-primary)] font-semibold'
                : 'text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)] hover:bg-[var(--tv-bg-hover)] font-medium'
            }`}
          >
            <Bot className="w-3.5 h-3.5" />
            <span>AI Providers</span>
          </button>

          <button
            type="button"
            data-testid="vault-tab-market_data"
            onClick={() => setSection('market_data')}
            className={`h-[30px] px-3 rounded-[6px] text-[12px] flex items-center gap-1.5 whitespace-nowrap transition-colors cursor-pointer ${
              section === 'market_data'
                ? 'bg-[var(--tv-bg-active)] text-[var(--tv-text-primary)] font-semibold'
                : 'text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)] hover:bg-[var(--tv-bg-hover)] font-medium'
            }`}
          >
            <Radio className="w-3.5 h-3.5" />
            <span>Market Data</span>
            {marketSecrets.length > 0 && (
              <span className="px-1.5 py-[1px] rounded bg-[var(--tv-bull)]/15 text-[var(--tv-bull)] font-mono text-[10px] tabular-nums">
                {marketSecrets.length}
              </span>
            )}
          </button>

          <button
            type="button"
            data-testid="vault-tab-broker"
            onClick={() => setSection('broker')}
            className={`h-[30px] px-3 rounded-[6px] text-[12px] flex items-center gap-1.5 whitespace-nowrap transition-colors cursor-pointer ${
              section === 'broker'
                ? 'bg-[var(--tv-bg-active)] text-[var(--tv-text-primary)] font-semibold'
                : 'text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)] hover:bg-[var(--tv-bg-hover)] font-medium'
            }`}
          >
            <Briefcase className="w-3.5 h-3.5" />
            <span>Brokers</span>
            {brokerSecrets.length > 0 && (
              <span className="px-1.5 py-[1px] rounded bg-[var(--tv-bull)]/15 text-[var(--tv-bull)] font-mono text-[10px] tabular-nums">
                {brokerSecrets.length}
              </span>
            )}
          </button>

          <button
            type="button"
            data-testid="vault-tab-webhook"
            onClick={() => setSection('webhook')}
            className={`h-[30px] px-3 rounded-[6px] text-[12px] flex items-center gap-1.5 whitespace-nowrap transition-colors cursor-pointer ${
              section === 'webhook'
                ? 'bg-[var(--tv-bg-active)] text-[var(--tv-text-primary)] font-semibold'
                : 'text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)] hover:bg-[var(--tv-bg-hover)] font-medium'
            }`}
          >
            <Globe className="w-3.5 h-3.5" />
            <span>Webhooks</span>
            {webhookSecrets.length > 0 && (
              <span className="px-1.5 py-[1px] rounded bg-[var(--tv-bull)]/15 text-[var(--tv-bull)] font-mono text-[10px] tabular-nums">
                {webhookSecrets.length}
              </span>
            )}
          </button>

          <button
            type="button"
            data-testid="provider-tab-engine"
            onClick={() => {
              setSection('engine');
              setConnectionsTab('engine');
            }}
            className={`ml-auto h-[30px] px-3 rounded-[6px] text-[12px] flex items-center gap-1.5 whitespace-nowrap transition-colors cursor-pointer ${
              section === 'engine'
                ? 'bg-[var(--tv-bg-active)] text-[var(--tv-text-primary)] font-semibold'
                : 'text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)] hover:bg-[var(--tv-bg-hover)] font-medium'
            }`}
          >
            <ShieldCheck className="w-3.5 h-3.5" />
            <span>Engine</span>
          </button>
        </div>

        {/* AI Provider Underline Sub-Tab Strip */}
        {section === 'ai' && (
          <div className="px-5 border-b border-[var(--tv-border)] flex items-center gap-4 overflow-x-auto no-scrollbar shrink-0 bg-[var(--tv-bg-panel)]">
            {PROVIDER_TABS.map((tab) => {
              const summary = agentProviders.find((p) => p.id === tab.id);
              const active = selectedAiTab === tab.id;
              const isDefault = activeAgentProvider === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  data-testid={`provider-tab-${tab.id}`}
                  onClick={() => setConnectionsTab(tab.id)}
                  className={`relative h-[38px] flex items-center gap-1.5 text-[12px] whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                    active
                      ? 'text-[var(--tv-text-primary)] font-semibold'
                      : 'text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)] font-medium'
                  }`}
                >
                  <span
                    className={`w-[6px] h-[6px] rounded-full shrink-0 ${
                      summary?.configured ? 'bg-[var(--tv-bull)]' : 'bg-[var(--tv-text-muted)]/40'
                    }`}
                  />
                  <span>{tab.label}</span>
                  {isDefault && (
                    <span className="text-[10px] font-medium text-[var(--tv-text-muted)]">
                      · Active
                    </span>
                  )}
                  {active && (
                    <span className="absolute bottom-0 left-0 right-0 h-[1.5px] bg-[var(--tv-text-primary)] rounded-t" />
                  )}
                </button>
              );
            })}
          </div>
        )}

        {/* Body */}
        <div className="p-5 overflow-y-auto flex flex-col gap-4 text-[12.5px]">
          {section === 'ai' && (
            <>
              {/* Provider Status Summary */}
              <div className="flex items-start justify-between gap-4 pb-3.5 border-b border-[var(--tv-border)]">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    {selectedAiTab === 'opencode' ? (
                      <Terminal className="w-4 h-4 text-[var(--tv-text-primary)]" />
                    ) : (
                      <Bot className="w-4 h-4 text-[var(--tv-text-primary)]" />
                    )}
                    <span className="font-semibold text-[13.5px] text-[var(--tv-text-primary)]">
                      {currentProvider?.label ?? selectedAiTab}
                    </span>
                    <span className="text-[12px] text-[var(--tv-text-muted)]">
                      {currentProvider?.vendor ?? ''}
                    </span>
                  </div>
                  <p className="text-[11.5px] text-[var(--tv-text-secondary)] leading-relaxed">
                    {selectedAiTab === 'opencode'
                      ? 'Connect an HTTPS OpenCode server (SSRF-guarded) to execute prompts with live market telemetry.'
                      : 'Executes all 10 trading terminal tools via server-side proxy. Keys are encrypted at rest with AES-256-GCM per account.'}
                  </p>
                </div>
                <div className="text-right shrink-0">
                  <div
                    className={`inline-flex items-center gap-1 text-[11.5px] font-semibold ${
                      currentProvider?.configured
                        ? 'text-[var(--tv-bull)]'
                        : 'text-[var(--tv-text-muted)]'
                    }`}
                  >
                    {currentProvider?.source === 'runtime' && <Lock className="w-3 h-3" />}
                    <span>
                      {currentProvider?.configured
                        ? currentProvider.source === 'runtime'
                          ? 'AES-256-GCM'
                          : 'Configured'
                        : 'Not configured'}
                    </span>
                  </div>
                  {currentProvider?.keyPreview && (
                    <div className="font-mono text-[10.5px] text-[var(--tv-text-muted)] mt-0.5">
                      {currentProvider.source === 'env' ? 'Env · ' : 'Vault · '}
                      {currentProvider.keyPreview}
                    </div>
                  )}
                </div>
              </div>

              {/* AI Provider Form */}
              <div className="flex flex-col gap-3.5">
                {selectedAiTab === 'opencode' ? (
                  <>
                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor="opencode-url-input"
                        className="text-[11.5px] font-medium text-[var(--tv-text-secondary)]"
                      >
                        OpenCode HTTPS Server URL
                      </label>
                      <input
                        id="opencode-url-input"
                        data-testid="opencode-url-input"
                        type="url"
                        value={serverUrlInput}
                        onChange={(e) => setServerUrlInput(e.target.value)}
                        placeholder="https://opencode.your-domain.com"
                        className="h-[36px] px-3 rounded-[7px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[12.5px] text-[var(--tv-text-primary)] placeholder:text-[var(--tv-text-muted)] focus:outline-none focus:border-[var(--tv-accent)]"
                      />
                      <span className="text-[11px] text-[var(--tv-text-muted)]">
                        Requires a public <code className="font-mono">https://</code> endpoint (run{' '}
                        <code className="font-mono">opencode serve</code> behind an HTTPS tunnel).
                        Localhost and private IPs are blocked.
                      </span>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div className="flex flex-col gap-1.5">
                        <label
                          htmlFor="opencode-auth-mode"
                          className="text-[11.5px] font-medium text-[var(--tv-text-secondary)]"
                        >
                          Authentication Mode
                        </label>
                        <select
                          id="opencode-auth-mode"
                          value={authModeInput}
                          onChange={(e) =>
                            setAuthModeInput(e.target.value as 'none' | 'bearer' | 'basic')
                          }
                          className="h-[36px] px-2.5 rounded-[7px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[12.5px] text-[var(--tv-text-primary)] cursor-pointer focus:outline-none focus:border-[var(--tv-accent)]"
                        >
                          <option value="none">None</option>
                          <option value="bearer">Bearer Token</option>
                          <option value="basic">Basic Auth</option>
                        </select>
                      </div>

                      {authModeInput === 'basic' && (
                        <div className="flex flex-col gap-1.5">
                          <label
                            htmlFor="opencode-username-input"
                            className="text-[11.5px] font-medium text-[var(--tv-text-secondary)]"
                          >
                            Username
                          </label>
                          <input
                            id="opencode-username-input"
                            type="text"
                            value={usernameInput}
                            onChange={(e) => setUsernameInput(e.target.value)}
                            placeholder="opencode"
                            className="h-[36px] px-3 rounded-[7px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[12.5px] text-[var(--tv-text-primary)] focus:outline-none focus:border-[var(--tv-accent)]"
                          />
                        </div>
                      )}
                    </div>

                    {authModeInput !== 'none' && (
                      <div className="flex flex-col gap-1.5">
                        <label
                          htmlFor="provider-key-input"
                          className="text-[11.5px] font-medium text-[var(--tv-text-secondary)]"
                        >
                          {authModeInput === 'basic' ? 'Password / Secret' : 'Bearer Token'}
                        </label>
                        <input
                          id="provider-key-input"
                          data-testid="provider-key-input"
                          type="password"
                          autoComplete="off"
                          value={apiKeyInput}
                          onChange={(e) => setApiKeyInput(e.target.value)}
                          placeholder={
                            currentProvider?.keyPreview
                              ? `Encrypted (${currentProvider.keyPreview}) — leave blank to keep`
                              : 'Paste OpenCode server auth token'
                          }
                          className="h-[36px] px-3 rounded-[7px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[12.5px] text-[var(--tv-text-primary)] placeholder:text-[var(--tv-text-muted)] focus:outline-none focus:border-[var(--tv-accent)]"
                        />
                      </div>
                    )}

                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor="provider-model-input"
                        className="text-[11.5px] font-medium text-[var(--tv-text-secondary)]"
                      >
                        Optional Model Override (<code className="font-mono">auto</code> or{' '}
                        <code className="font-mono">provider/model</code>)
                      </label>
                      <input
                        id="provider-model-input"
                        type="text"
                        value={modelInput}
                        onChange={(e) => setModelInput(e.target.value)}
                        placeholder="auto"
                        className="h-[36px] px-3 rounded-[7px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[12.5px] font-mono text-[var(--tv-text-primary)] focus:outline-none focus:border-[var(--tv-accent)]"
                      />
                    </div>
                  </>
                ) : (
                  <>
                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor="provider-key-input"
                        className="text-[11.5px] font-medium text-[var(--tv-text-secondary)]"
                      >
                        {currentProvider?.label ?? selectedAiTab} API Key
                      </label>
                      <input
                        id="provider-key-input"
                        data-testid="provider-key-input"
                        type="password"
                        autoComplete="off"
                        value={apiKeyInput}
                        onChange={(e) => setApiKeyInput(e.target.value)}
                        placeholder={
                          currentProvider?.keyPreview
                            ? `Encrypted (${currentProvider.keyPreview}) — enter new key to replace`
                            : KEY_PLACEHOLDERS[selectedAiTab]
                        }
                        className="h-[36px] px-3 rounded-[7px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[12.5px] text-[var(--tv-text-primary)] placeholder:text-[var(--tv-text-muted)] focus:outline-none focus:border-[var(--tv-accent)]"
                      />
                    </div>

                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor="provider-model-select"
                        className="text-[11.5px] font-medium text-[var(--tv-text-secondary)]"
                      >
                        Model
                      </label>
                      <select
                        id="provider-model-select"
                        data-testid="provider-model-select"
                        value={modelInput}
                        onChange={(e) => setModelInput(e.target.value)}
                        className="h-[36px] px-2.5 rounded-[7px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[12.5px] font-mono text-[var(--tv-text-primary)] cursor-pointer focus:outline-none focus:border-[var(--tv-accent)]"
                      >
                        {(currentProvider?.availableModels ?? [modelInput]).map((m) => (
                          <option key={m} value={m}>
                            {m}
                          </option>
                        ))}
                      </select>
                    </div>
                  </>
                )}

                {/* Feedback Banner */}
                {feedback && (
                  <div
                    data-testid="provider-feedback-banner"
                    className={`px-3.5 py-2.5 rounded-[7px] border text-[12px] flex items-start gap-2 ${
                      feedback.ok
                        ? 'border-[var(--tv-bull)]/40 bg-[var(--tv-bull)]/10 text-[var(--tv-bull)]'
                        : 'border-[var(--tv-bear)]/40 bg-[var(--tv-bear)]/10 text-[var(--tv-bear)]'
                    }`}
                  >
                    {feedback.ok ? (
                      <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                    ) : (
                      <XCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    )}
                    <span className="leading-snug">{feedback.text}</span>
                  </div>
                )}

                {/* Action Footer */}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[var(--tv-border)]">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      data-testid="provider-save-activate-btn"
                      disabled={saving || testing}
                      onClick={() => void handleSaveProvider(true)}
                      className="h-[34px] px-4 rounded-[7px] bg-[var(--tv-cta-bg)] hover:bg-[var(--tv-cta-hover)] disabled:opacity-40 text-[var(--tv-cta-text)] text-[12px] font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
                    >
                      <Plug className="w-3.5 h-3.5" />
                      <span>{saving ? 'Saving…' : 'Save & Activate'}</span>
                    </button>

                    <button
                      type="button"
                      data-testid="provider-test-btn"
                      disabled={testing || saving}
                      onClick={() => void handleTestProvider()}
                      className="h-[34px] px-3.5 rounded-[7px] border border-[var(--tv-border)] bg-[var(--tv-bg-elevated)] hover:bg-[var(--tv-bg-hover)] disabled:opacity-50 text-[var(--tv-text-primary)] text-[12px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${testing ? 'animate-spin' : ''}`} />
                      <span>{testing ? 'Testing…' : 'Test Connection'}</span>
                    </button>
                  </div>

                  {currentProvider?.source === 'runtime' && (
                    <button
                      type="button"
                      data-testid="provider-clear-btn"
                      disabled={clearing}
                      onClick={() => void handleClearKey()}
                      className="h-[34px] px-3 rounded-[7px] border border-[var(--tv-bear)]/35 bg-[var(--tv-bear)]/10 hover:bg-[var(--tv-bear)]/18 text-[var(--tv-bear)] text-[11.5px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>Clear Saved</span>
                    </button>
                  )}
                </div>
              </div>
            </>
          )}

          {section === 'market_data' &&
            renderVaultSection(
              'market_data',
              MARKET_DATA_PROVIDERS,
              marketSecrets,
              selectedMarketFeedId,
              setSelectedMarketFeedId,
            )}

          {section === 'broker' &&
            renderVaultSection(
              'broker',
              BROKER_PROVIDERS,
              brokerSecrets,
              selectedBrokerId,
              setSelectedBrokerId,
            )}

          {section === 'webhook' && (
            <div className="flex flex-col gap-4">
              {/* Saved Encrypted Webhooks List */}
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--tv-text-muted)]">
                    Saved HTTPS Webhooks ({webhookSecrets.length})
                  </span>
                  {loadingSecrets && (
                    <span className="text-[11px] text-[var(--tv-text-muted)]">Refreshing…</span>
                  )}
                </div>

                {webhookSecrets.length === 0 ? (
                  <div className="px-4 py-5 rounded-[8px] border border-dashed border-[var(--tv-border)] text-center text-[11.5px] text-[var(--tv-text-muted)]">
                    No webhook destinations configured yet. Add a public HTTPS endpoint below for
                    encrypted alert and execution notifications.
                  </div>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    {webhookSecrets.map((wh) => (
                      <div
                        key={wh.id}
                        data-testid={`vault-webhook-row-${wh.id}`}
                        className="px-3.5 py-2.5 rounded-[8px] border border-[var(--tv-border)] bg-[var(--tv-bg-elevated)]/65 flex items-center justify-between gap-3"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="font-semibold text-[12.5px] text-[var(--tv-text-primary)] truncate">
                              {wh.label}
                            </span>
                            <span className="px-1.5 py-[1px] rounded bg-[var(--tv-bg-active)] font-mono text-[10px] text-[var(--tv-text-secondary)]">
                              {wh.providerId}
                            </span>
                            {wh.encrypted && (
                              <span className="inline-flex items-center gap-1 text-[10px] font-mono text-[var(--tv-bull)]">
                                <Lock className="w-2.5 h-2.5" />
                                {wh.maskedKey || 'Encrypted'}
                              </span>
                            )}
                          </div>
                          {wh.baseUrl && (
                            <div className="font-mono text-[11px] text-[var(--tv-text-muted)] truncate mt-0.5">
                              {wh.baseUrl}
                            </div>
                          )}
                        </div>

                        <button
                          type="button"
                          disabled={vaultDeletingId === wh.id}
                          aria-label={`Delete webhook ${wh.label}`}
                          onClick={() => void handleDeleteVaultSecret(wh)}
                          className="p-1.5 rounded-[6px] text-[var(--tv-text-muted)] hover:text-[var(--tv-bear)] hover:bg-[var(--tv-bear)]/10 transition-colors cursor-pointer shrink-0"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Add New Webhook Form */}
              <div className="p-4 rounded-[9px] border border-[var(--tv-border)] bg-[var(--tv-bg-elevated)]/45 flex flex-col gap-3">
                <div className="font-semibold text-[12.5px] text-[var(--tv-text-primary)]">
                  Register HTTPS Webhook Destination
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="flex flex-col gap-1.5">
                    <label
                      htmlFor="webhook-provider-select"
                      className="text-[11.5px] font-medium text-[var(--tv-text-secondary)]"
                    >
                      Destination Type
                    </label>
                    <select
                      id="webhook-provider-select"
                      value={webhookProviderId}
                      onChange={(e) => setWebhookProviderId(e.target.value)}
                      className="h-[36px] px-2.5 rounded-[7px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[12px] text-[var(--tv-text-primary)] cursor-pointer focus:outline-none focus:border-[var(--tv-accent)]"
                    >
                      {WEBHOOK_PRESETS.map((preset) => (
                        <option key={preset.id} value={preset.id}>
                          {preset.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <label
                      htmlFor="webhook-label-input"
                      className="text-[11.5px] font-medium text-[var(--tv-text-secondary)]"
                    >
                      Label
                    </label>
                    <input
                      id="webhook-label-input"
                      data-testid="vault-webhook-label-input"
                      type="text"
                      value={webhookLabel}
                      onChange={(e) => setWebhookLabel(e.target.value)}
                      placeholder="e.g. Execution Desk"
                      className="h-[36px] px-3 rounded-[7px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[12px] text-[var(--tv-text-primary)] placeholder:text-[var(--tv-text-muted)] focus:outline-none focus:border-[var(--tv-accent)]"
                    />
                  </div>

                  <div className="sm:col-span-2 flex flex-col gap-1.5">
                    <label
                      htmlFor="webhook-url-input"
                      className="text-[11.5px] font-medium text-[var(--tv-text-secondary)]"
                    >
                      Public HTTPS Endpoint URL
                    </label>
                    <input
                      id="webhook-url-input"
                      data-testid="vault-webhook-url-input"
                      type="url"
                      value={webhookUrlInput}
                      onChange={(e) => setWebhookUrlInput(e.target.value)}
                      placeholder="https://hooks.your-domain.com/tv-ultra"
                      className="h-[36px] px-3 rounded-[7px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[12px] font-mono text-[var(--tv-text-primary)] placeholder:text-[var(--tv-text-muted)] focus:outline-none focus:border-[var(--tv-accent)]"
                    />
                    <span className="text-[10.5px] text-[var(--tv-text-muted)]">
                      Validated against SSRF — private, loopback, and non-HTTPS endpoints are rejected.
                    </span>
                  </div>

                  <div className="sm:col-span-2 flex flex-col gap-1.5">
                    <label
                      htmlFor="webhook-secret-input"
                      className="text-[11.5px] font-medium text-[var(--tv-text-secondary)]"
                    >
                      Optional Signing Secret / Bearer Token
                    </label>
                    <input
                      id="webhook-secret-input"
                      data-testid="vault-webhook-secret-input"
                      type="password"
                      autoComplete="off"
                      value={webhookSecretInput}
                      onChange={(e) => setWebhookSecretInput(e.target.value)}
                      placeholder="Encrypted with AES-256-GCM and never revealed again"
                      className="h-[36px] px-3 rounded-[7px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[12px] text-[var(--tv-text-primary)] placeholder:text-[var(--tv-text-muted)] focus:outline-none focus:border-[var(--tv-accent)]"
                    />
                  </div>
                </div>

                {vaultFeedback && (
                  <div
                    data-testid="vault-feedback-banner"
                    className={`px-3.5 py-2.5 rounded-[7px] border text-[12px] flex items-start gap-2 ${
                      vaultFeedback.ok
                        ? 'border-[var(--tv-bull)]/40 bg-[var(--tv-bull)]/10 text-[var(--tv-bull)]'
                        : 'border-[var(--tv-bear)]/40 bg-[var(--tv-bear)]/10 text-[var(--tv-bear)]'
                    }`}
                  >
                    {vaultFeedback.ok ? (
                      <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                    ) : (
                      <XCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    )}
                    <span className="leading-snug">{vaultFeedback.text}</span>
                  </div>
                )}

                <div className="pt-1 flex justify-start">
                  <button
                    type="button"
                    data-testid="vault-webhook-save-btn"
                    disabled={vaultSaving}
                    onClick={() => void handleSaveWebhook()}
                    className="h-[34px] px-4 rounded-[7px] bg-[var(--tv-cta-bg)] hover:bg-[var(--tv-cta-hover)] disabled:opacity-45 text-[var(--tv-cta-text)] text-[12px] font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
                  >
                    <Lock className="w-3.5 h-3.5" />
                    <span>{vaultSaving ? 'Saving…' : 'Save Webhook'}</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {section === 'engine' && (
            <>
              {/* Core Engines Grid */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="p-3.5 rounded-[8px] border border-[var(--tv-border)] bg-[var(--tv-bg-elevated)]/60">
                  <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--tv-text-muted)] mb-1.5">
                    <Bot className="w-3.5 h-3.5 text-[var(--tv-accent)]" />
                    <span>Active AI Engine</span>
                  </div>
                  <div className="font-semibold text-[13px] text-[var(--tv-text-primary)]">
                    {agentProviders.find((p) => p.id === activeAgentProvider)?.label ?? 'Gemini'}
                  </div>
                  <div className="mt-1 font-mono text-[11px] text-[var(--tv-text-muted)] truncate">
                    {agentProviders.find((p) => p.id === activeAgentProvider)?.model ??
                      'gemini-4-hydrogen'}
                  </div>
                </div>

                <div className="p-3.5 rounded-[8px] border border-[var(--tv-border)] bg-[var(--tv-bg-elevated)]/60">
                  <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--tv-text-muted)] mb-1.5">
                    <Activity className="w-3.5 h-3.5 text-[var(--tv-bull)]" />
                    <span>Market Data Stream</span>
                  </div>
                  <div className="font-semibold text-[13px] text-[var(--tv-text-primary)] capitalize">
                    {streamStatus === 'live' ? 'SSE Live Stream' : `Feed: ${streamStatus}`}
                  </div>
                  <div className="mt-1 text-[11px] text-[var(--tv-text-muted)]">
                    {barsSource === 'live'
                      ? 'Live Interbank / Exchange'
                      : 'Deterministic Quant Feed'}
                  </div>
                </div>

                <div className="p-3.5 rounded-[8px] border border-[var(--tv-border)] bg-[var(--tv-bg-elevated)]/60">
                  <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--tv-text-muted)] mb-1.5">
                    <Database className="w-3.5 h-3.5 text-[var(--tv-text-secondary)]" />
                    <span>Paper Risk Firewall</span>
                  </div>
                  <div className="font-mono font-semibold text-[13px] text-[var(--tv-text-primary)] tabular-nums">
                    ${(paperAccount?.equity ?? 100_000).toLocaleString()}
                  </div>
                  <div className="mt-1 text-[11px] text-[var(--tv-text-muted)] tabular-nums">
                    Max {paperAccount?.firewall.maxOpenPositions ?? 5} pos ·{' '}
                    {paperAccount?.firewall.maxTotalExposurePct ?? 85}% exp
                  </div>
                </div>
              </div>

              {/* 10 Executable Agent Tools Manifest */}
              <div>
                <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--tv-text-muted)] mb-2">
                  Registered Autonomous Tools ({AGENT_TOOLS.length})
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                  {AGENT_TOOLS.map((t) => (
                    <div
                      key={t.name}
                      className="px-3 py-2 rounded-[7px] border border-[var(--tv-border)] bg-[var(--tv-bg-elevated)]/40"
                    >
                      <div className="font-mono text-[11px] font-semibold text-[var(--tv-text-primary)]">
                        {t.name}
                      </div>
                      <div className="text-[10.5px] text-[var(--tv-text-muted)] mt-0.5">
                        {t.desc}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
