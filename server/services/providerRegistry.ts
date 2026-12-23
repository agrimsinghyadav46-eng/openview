import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  AgentProviderId,
  AgentProviderSummary,
  AgentProviderTestResponse,
  AgentProviderUpdateRequest,
  AgentProvidersResponse,
  ConnectionErrorCode,
} from '../../shared/types.js';
import { getDb, type AppDb } from '../db/client.js';
import {
  maskSecret as envelopeMaskSecret,
  redactSecretsForLogs,
} from '../security/cryptoEnvelope.js';
import {
  assertPublicHttpsUrl,
  isPrivateOrReservedIp,
  ssrfSafeFetch,
  SsrfBlockedError,
  validatePublicHttpsUrl,
  type DnsLookupFn,
} from '../security/ssrf.js';
import {
  DEFAULT_GEMINI_MODEL,
  FALLBACK_GEMINI_MODEL,
  testGeminiConnection,
} from './geminiClient.js';
import {
  getDecryptedProviderConfig,
  listDecryptedProviderConfigs,
  recordSecretTestStatus,
  upsertUserSecret,
  type DecryptedProviderConfig,
} from './secretsStore.js';

export const VALID_AGENT_PROVIDERS: readonly AgentProviderId[] = [
  'gemini',
  'claude',
  'openai',
  'groq',
  'opencode',
] as const;

export function isValidAgentProvider(value: unknown): value is AgentProviderId {
  return (
    typeof value === 'string' &&
    (VALID_AGENT_PROVIDERS as readonly string[]).includes(value)
  );
}

interface ProviderMetadata {
  id: AgentProviderId;
  label: string;
  vendor: string;
  defaultModel: string;
  availableModels: string[];
  envVar: string;
}

const PROVIDER_META: Record<AgentProviderId, ProviderMetadata> = {
  gemini: {
    id: 'gemini',
    label: 'Gemini',
    vendor: 'Google AI',
    defaultModel: DEFAULT_GEMINI_MODEL,
    availableModels: [DEFAULT_GEMINI_MODEL, FALLBACK_GEMINI_MODEL],
    envVar: 'GEMINI_API_KEY',
  },
  claude: {
    id: 'claude',
    label: 'Claude',
    vendor: 'Anthropic',
    defaultModel: 'claude-sonnet-4-5',
    availableModels: [
      'claude-sonnet-4-5',
      'claude-3-7-sonnet-latest',
      'claude-3-5-sonnet-latest',
      'claude-3-5-haiku-latest',
    ],
    envVar: 'ANTHROPIC_API_KEY',
  },
  openai: {
    id: 'openai',
    label: 'ChatGPT',
    vendor: 'OpenAI',
    defaultModel: 'gpt-4o',
    availableModels: ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-mini', 'o3-mini'],
    envVar: 'OPENAI_API_KEY',
  },
  groq: {
    id: 'groq',
    label: 'Groq',
    vendor: 'Groq Cloud',
    defaultModel: 'llama-3.3-70b-versatile',
    availableModels: [
      'llama-3.3-70b-versatile',
      'llama-3.1-8b-instant',
      'qwen/qwen3-32b',
      'mixtral-8x7b-32768',
    ],
    envVar: 'GROQ_API_KEY',
  },
  opencode: {
    id: 'opencode',
    label: 'OpenCode',
    vendor: 'OpenCode Server',
    defaultModel: 'auto',
    availableModels: ['auto'],
    envVar: 'OPENCODE_AUTH_TOKEN',
  },
};

export interface ProviderRuntimeConfig {
  provider: AgentProviderId;
  apiKey: string | null;
  source: 'env' | 'runtime' | 'none';
  model: string;
  serverUrl: string;
  authMode: 'none' | 'bearer' | 'basic';
  username: string;
}

interface ScopedProviderState {
  userId: string;
  activeProvider: AgentProviderId;
  configs: Record<AgentProviderId, ProviderRuntimeConfig>;
}

const MODEL_NAME_PATTERN = /^[a-zA-Z0-9._:/-]{1,120}$/;
const providerContextStorage = new AsyncLocalStorage<ScopedProviderState>();

export function maskSecret(secret?: string | null): string {
  return envelopeMaskSecret(secret);
}

export function isBlockedIpAddress(ipRaw: string): boolean {
  return isPrivateOrReservedIp(ipRaw);
}

export function validateOpenCodeUrl(
  rawUrl: string,
): { ok: true; normalized: string; hostname: string } | { ok: false; error: string } {
  const checked = validatePublicHttpsUrl(rawUrl, { maxLength: 512 });
  if (!checked.ok) {
    return { ok: false, error: checked.error };
  }
  return {
    ok: true,
    normalized: checked.normalized,
    hostname: checked.hostname,
  };
}

export async function assertSafeOpenCodeEndpoint(
  rawUrl: string,
  opts?: { lookup?: DnsLookupFn },
): Promise<{ ok: true; normalized: string } | { ok: false; error: string }> {
  try {
    const verified = await assertPublicHttpsUrl(rawUrl, {
      maxLength: 512,
      lookup: opts?.lookup,
    });
    return { ok: true, normalized: verified.normalized };
  } catch (err) {
    if (err instanceof SsrfBlockedError) {
      return { ok: false, error: err.message };
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Invalid OpenCode server URL.',
    };
  }
}

function getEnvSecret(provider: AgentProviderId): string | null {
  const envVar = PROVIDER_META[provider].envVar;
  const val = process.env[envVar]?.trim();
  return val || null;
}

function buildRuntimeConfigFromRow(
  provider: AgentProviderId,
  row: DecryptedProviderConfig | null,
): ProviderRuntimeConfig {
  const meta = PROVIDER_META[provider];
  const storedKey = row?.secrets.apiKey?.trim() || null;
  const envKey = getEnvSecret(provider);
  const apiKey = storedKey ?? envKey;
  const source: 'env' | 'runtime' | 'none' = storedKey ? 'runtime' : envKey ? 'env' : 'none';

  const cfg = row?.config ?? {};
  const rawAuthMode = cfg.authMode;
  const authMode: 'none' | 'bearer' | 'basic' =
    rawAuthMode === 'bearer' || rawAuthMode === 'basic' || rawAuthMode === 'none'
      ? rawAuthMode
      : provider === 'opencode' && envKey
        ? 'bearer'
        : 'none';

  const envOpenCodeUrl =
    provider === 'opencode' ? process.env.OPENCODE_SERVER_URL?.trim() || '' : '';
  const serverUrl =
    provider === 'opencode' ? (row?.baseUrl?.trim() || envOpenCodeUrl) : '';

  const username =
    typeof cfg.username === 'string' && cfg.username.trim() ? cfg.username.trim() : 'opencode';

  return {
    provider,
    apiKey,
    source,
    model: row?.model?.trim() || meta.defaultModel,
    serverUrl,
    authMode,
    username,
  };
}

function isRuntimeConfigConfigured(cfg: ProviderRuntimeConfig): boolean {
  if (cfg.provider === 'opencode') {
    return Boolean(cfg.serverUrl && validateOpenCodeUrl(cfg.serverUrl).ok);
  }
  return Boolean(cfg.apiKey);
}

function buildDefaultScopedConfigs(): Record<AgentProviderId, ProviderRuntimeConfig> {
  return {
    gemini: buildRuntimeConfigFromRow('gemini', null),
    claude: buildRuntimeConfigFromRow('claude', null),
    openai: buildRuntimeConfigFromRow('openai', null),
    groq: buildRuntimeConfigFromRow('groq', null),
    opencode: buildRuntimeConfigFromRow('opencode', null),
  };
}

async function loadUserProviderState(
  userId: string,
  db: AppDb = getDb(),
): Promise<{
  activeProvider: AgentProviderId;
  rowsById: Map<AgentProviderId, DecryptedProviderConfig>;
  configs: Record<AgentProviderId, ProviderRuntimeConfig>;
}> {
  const rows = await listDecryptedProviderConfigs(userId, { category: 'ai', db });
  const rowsById = new Map<AgentProviderId, DecryptedProviderConfig>();
  let activeProvider: AgentProviderId = 'gemini';

  for (const row of rows) {
    if (!isValidAgentProvider(row.providerId)) continue;
    if (!rowsById.has(row.providerId) || row.label === 'default') {
      rowsById.set(row.providerId, row);
    }
    if (row.isDefault) {
      activeProvider = row.providerId;
    }
  }

  const configs = {
    gemini: buildRuntimeConfigFromRow('gemini', rowsById.get('gemini') ?? null),
    claude: buildRuntimeConfigFromRow('claude', rowsById.get('claude') ?? null),
    openai: buildRuntimeConfigFromRow('openai', rowsById.get('openai') ?? null),
    groq: buildRuntimeConfigFromRow('groq', rowsById.get('groq') ?? null),
    opencode: buildRuntimeConfigFromRow('opencode', rowsById.get('opencode') ?? null),
  };

  return { activeProvider, rowsById, configs };
}

export async function getActiveAgentProviderForUser(
  userId: string,
  db: AppDb = getDb(),
): Promise<AgentProviderId> {
  const { activeProvider } = await loadUserProviderState(userId, db);
  return activeProvider;
}

export async function getProviderRuntimeConfigForUser(
  userId: string,
  provider: AgentProviderId,
  db: AppDb = getDb(),
): Promise<ProviderRuntimeConfig> {
  const row = await getDecryptedProviderConfig(userId, provider, {
    category: 'ai',
    label: 'default',
    db,
  });
  return buildRuntimeConfigFromRow(provider, row);
}

export async function isProviderConfiguredForUser(
  userId: string,
  provider: AgentProviderId,
  db: AppDb = getDb(),
): Promise<boolean> {
  const cfg = await getProviderRuntimeConfigForUser(userId, provider, db);
  return isRuntimeConfigConfigured(cfg);
}

export async function getMaskedProvidersStatusForUser(
  userId: string,
  db: AppDb = getDb(),
): Promise<AgentProvidersResponse> {
  const { activeProvider, rowsById, configs } = await loadUserProviderState(userId, db);
  const envOpenCodeUrl = process.env.OPENCODE_SERVER_URL?.trim() || '';

  const providers: AgentProviderSummary[] = VALID_AGENT_PROVIDERS.map((id) => {
    const meta = PROVIDER_META[id];
    const cfg = configs[id];
    const row = rowsById.get(id);
    const configured = isRuntimeConfigConfigured(cfg);
    const source: 'env' | 'runtime' | 'none' =
      id === 'opencode'
        ? row?.baseUrl?.trim()
          ? 'runtime'
          : cfg.serverUrl && cfg.serverUrl === envOpenCodeUrl && Boolean(envOpenCodeUrl)
            ? 'env'
            : cfg.serverUrl
              ? 'runtime'
              : 'none'
        : cfg.source;

    return {
      id,
      label: meta.label,
      vendor: meta.vendor,
      configured,
      source,
      keyPreview: maskSecret(cfg.apiKey),
      model: cfg.model,
      availableModels: meta.availableModels,
      ...(id === 'opencode'
        ? {
            serverUrl: cfg.serverUrl,
            authMode: cfg.authMode,
            username: cfg.username,
          }
        : {}),
    };
  });

  return {
    ok: true,
    activeProvider,
    providers,
  };
}

export async function updateProviderConfigForUser(
  userId: string,
  req: AgentProviderUpdateRequest,
  opts?: { db?: AppDb; dnsLookup?: DnsLookupFn },
): Promise<{ ok: true; status: AgentProvidersResponse } | { ok: false; error: string }> {
  if (!isValidAgentProvider(req.provider)) {
    return { ok: false, error: 'Unsupported AI provider.' };
  }

  const db = opts?.db ?? getDb();
  const dnsLookup = opts?.dnsLookup;
  const existing = await getDecryptedProviderConfig(userId, req.provider, {
    category: 'ai',
    label: 'default',
    db,
  });

  let nextModel = existing?.model || PROVIDER_META[req.provider].defaultModel;
  if (req.model !== undefined) {
    const trimmedModel = req.model.trim();
    if (trimmedModel) {
      if (!MODEL_NAME_PATTERN.test(trimmedModel)) {
        return { ok: false, error: 'Invalid model identifier format.' };
      }
      nextModel = trimmedModel;
    } else {
      nextModel = PROVIDER_META[req.provider].defaultModel;
    }
  }

  let nextBaseUrl: string | undefined = undefined;
  const nextConfig: Record<string, unknown> = {
    ...((existing?.config ?? {}) as Record<string, unknown>),
  };

  if (req.provider === 'opencode') {
    if (req.serverUrl !== undefined) {
      const trimmedUrl = req.serverUrl.trim();
      if (!trimmedUrl) {
        nextBaseUrl = '';
      } else {
        const checked = await assertSafeOpenCodeEndpoint(trimmedUrl, { lookup: dnsLookup });
        if (!checked.ok) {
          return { ok: false, error: checked.error };
        }
        nextBaseUrl = checked.normalized;
      }
    }
    if (req.authMode !== undefined) {
      if (req.authMode !== 'none' && req.authMode !== 'bearer' && req.authMode !== 'basic') {
        return { ok: false, error: 'Invalid OpenCode auth mode.' };
      }
      nextConfig.authMode = req.authMode;
    }
    if (req.username !== undefined) {
      nextConfig.username = req.username.trim().slice(0, 80) || 'opencode';
    }
  }

  let apiKeyToStore: string | undefined;
  if (typeof req.apiKey === 'string') {
    const trimmedKey = req.apiKey.trim();
    if (trimmedKey.length > 0) {
      if (trimmedKey.length > 512) {
        return { ok: false, error: 'API key or token exceeds maximum length.' };
      }
      apiKeyToStore = trimmedKey;
    }
  }

  try {
    await upsertUserSecret(
      userId,
      {
        providerId: req.provider,
        category: 'ai',
        label: 'default',
        model: nextModel,
        ...(nextBaseUrl !== undefined ? { baseUrl: nextBaseUrl } : {}),
        ...(apiKeyToStore ? { apiKey: apiKeyToStore } : {}),
        config: nextConfig,
        enabled: true,
        ...(req.setActive ? { isDefault: true } : {}),
      },
      { db, dnsLookup },
    );
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to save provider configuration.',
    };
  }

  const status = await getMaskedProvidersStatusForUser(userId, db);
  return { ok: true, status };
}

export async function clearProviderRuntimeKeyForUser(
  userId: string,
  provider: AgentProviderId,
  db: AppDb = getDb(),
): Promise<AgentProvidersResponse> {
  const existing = await getDecryptedProviderConfig(userId, provider, {
    category: 'ai',
    label: 'default',
    db,
  });

  if (existing) {
    const nextConfig: Record<string, unknown> = { ...existing.config };
    if (provider === 'opencode') {
      nextConfig.authMode = process.env.OPENCODE_AUTH_TOKEN?.trim() ? 'bearer' : 'none';
    }
    await upsertUserSecret(
      userId,
      {
        providerId: provider,
        category: 'ai',
        label: 'default',
        clearSecret: true,
        ...(provider === 'opencode' ? { baseUrl: '' } : {}),
        config: nextConfig,
      },
      { db },
    );
  }

  return getMaskedProvidersStatusForUser(userId, db);
}

/**
 * Runs an async callback with the authenticated user's decrypted AI providers
 * bound in AsyncLocalStorage so legacy sync consumers (e.g., tradingAgent.ts)
 * read isolated per-user credentials with zero cross-tenant state sharing.
 */
export async function runWithUserProviderContext<T>(
  userId: string,
  fn: () => Promise<T>,
  db: AppDb = getDb(),
): Promise<T> {
  const { activeProvider, configs } = await loadUserProviderState(userId, db);
  return providerContextStorage.run({ userId, activeProvider, configs }, fn);
}

/**
 * Backward-compatible synchronous helpers — read from the request-scoped
 * AsyncLocalStorage context when present, or fall back to safe env-only defaults.
 */
export function getActiveAgentProvider(): AgentProviderId {
  return providerContextStorage.getStore()?.activeProvider ?? 'gemini';
}

export function getProviderRuntimeConfig(provider: AgentProviderId): ProviderRuntimeConfig {
  const scoped = providerContextStorage.getStore();
  if (scoped) {
    return { ...scoped.configs[provider] };
  }
  return buildDefaultScopedConfigs()[provider];
}

export function isProviderConfigured(provider: AgentProviderId): boolean {
  return isRuntimeConfigConfigured(getProviderRuntimeConfig(provider));
}

export function scrubProviderSecrets(
  message: string,
  extraSecrets: readonly string[] = [],
): string {
  const candidates: string[] = [...extraSecrets];
  const scoped = providerContextStorage.getStore();
  for (const id of VALID_AGENT_PROVIDERS) {
    const scopedKey = scoped?.configs[id]?.apiKey;
    if (scopedKey) candidates.push(scopedKey);
    const envKey = getEnvSecret(id);
    if (envKey) candidates.push(envKey);
  }
  return redactSecretsForLogs(message, candidates);
}

export function buildOpenCodeAuthHeaders(cfg: {
  authMode: 'none' | 'bearer' | 'basic';
  apiKey: string | null;
  username: string;
}): Record<string, string> {
  if (!cfg.apiKey || cfg.authMode === 'none') return {};
  if (cfg.authMode === 'basic') {
    const encoded = Buffer.from(`${cfg.username || 'opencode'}:${cfg.apiKey}`).toString('base64');
    return { Authorization: `Basic ${encoded}` };
  }
  return { Authorization: `Bearer ${cfg.apiKey}` };
}

function mapHttpErrorCode(status: number): ConnectionErrorCode {
  if (status === 401) return 'AUTH_INVALID';
  if (status === 403) return 'FORBIDDEN';
  if (status === 404) return 'MODEL_NOT_FOUND';
  if (status === 429) return 'RATE_LIMITED';
  if (status >= 500) return 'UNREACHABLE';
  return 'BAD_REQUEST';
}

export async function testProviderConnectionForUser(
  userId: string,
  provider: AgentProviderId,
  opts?: { db?: AppDb; dnsLookup?: DnsLookupFn },
): Promise<{ status: number; body: AgentProviderTestResponse }> {
  const db = opts?.db ?? getDb();
  const cfg = await getProviderRuntimeConfigForUser(userId, provider, db);
  const secretsToScrub = cfg.apiKey ? [cfg.apiKey] : [];

  const recordOutcome = async (ok: boolean, code?: string) => {
    try {
      await recordSecretTestStatus(userId, provider, ok ? 'ok' : (code || 'error'), { db });
    } catch {
      // Non-fatal telemetry update
    }
  };

  if (provider === 'gemini') {
    const res = await testGeminiConnection(
      cfg.apiKey
        ? {
            enabled: true,
            authMode: 'apiKey',
            apiKey: cfg.apiKey,
            model: cfg.model as 'gemini-4-hydrogen',
          }
        : undefined,
    );
    await recordOutcome(res.body.ok, res.body.code);
    return {
      status: res.status,
      body: {
        ok: res.body.ok,
        provider: 'gemini',
        model: res.body.models?.[0] ?? cfg.model,
        message: scrubProviderSecrets(res.body.message, secretsToScrub),
        code: res.body.code,
      },
    };
  }

  if (provider === 'opencode') {
    if (!cfg.serverUrl) {
      return {
        status: 400,
        body: {
          ok: false,
          provider: 'opencode',
          code: 'MISSING_CREDENTIALS',
          message: 'Enter your OpenCode HTTPS server URL and save before testing.',
        },
      };
    }
    const safeCheck = await assertSafeOpenCodeEndpoint(cfg.serverUrl, {
      lookup: opts?.dnsLookup,
    });
    if (!safeCheck.ok) {
      await recordOutcome(false, 'SSRF_BLOCKED');
      return {
        status: 400,
        body: {
          ok: false,
          provider: 'opencode',
          code: 'BAD_REQUEST',
          message: safeCheck.error,
        },
      };
    }

    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...buildOpenCodeAuthHeaders(cfg),
    };
    const endpoints = [
      `${safeCheck.normalized}/global/health`,
      `${safeCheck.normalized}/config/providers`,
    ];
    let lastError = 'Unable to reach OpenCode server.';

    for (const url of endpoints) {
      try {
        const res = await ssrfSafeFetch(url, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(10_000),
          redirect: 'error',
        });
        if (res.ok) {
          let versionSuffix = '';
          try {
            const payload = (await res.json()) as { version?: string };
            if (payload?.version) versionSuffix = ` (v${payload.version})`;
          } catch {
            // non-JSON health response is still OK
          }
          await recordOutcome(true);
          return {
            status: 200,
            body: {
              ok: true,
              provider: 'opencode',
              model: cfg.model,
              message: `Connected to OpenCode server${versionSuffix}.`,
            },
          };
        }
        if (res.status === 401 || res.status === 403) {
          const code = mapHttpErrorCode(res.status);
          await recordOutcome(false, code);
          return {
            status: res.status,
            body: {
              ok: false,
              provider: 'opencode',
              code,
              message: `OpenCode rejected authentication (HTTP ${res.status}). Check your Auth Mode and Token.`,
            },
          };
        }
        lastError = `OpenCode server returned HTTP ${res.status}.`;
      } catch (err) {
        lastError = scrubProviderSecrets(
          err instanceof Error ? err.message : String(err),
          secretsToScrub,
        );
      }
    }

    await recordOutcome(false, 'UNREACHABLE');
    return {
      status: 502,
      body: {
        ok: false,
        provider: 'opencode',
        code: 'UNREACHABLE',
        message: `Could not reach OpenCode server: ${lastError}`,
      },
    };
  }

  // Claude, OpenAI (ChatGPT), Groq
  if (!cfg.apiKey) {
    return {
      status: 400,
      body: {
        ok: false,
        provider,
        code: 'MISSING_CREDENTIALS',
        message: `${PROVIDER_META[provider].label} API key is not configured yet.`,
      },
    };
  }

  try {
    if (provider === 'claude') {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': cfg.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: cfg.model,
          max_tokens: 12,
          messages: [{ role: 'user', content: 'Reply with OK.' }],
        }),
        signal: AbortSignal.timeout(12_000),
      });
      if (res.ok) {
        await recordOutcome(true);
        return {
          status: 200,
          body: {
            ok: true,
            provider: 'claude',
            model: cfg.model,
            message: `Connected to Anthropic Claude (${cfg.model}).`,
          },
        };
      }
      const errText = await res.text().catch(() => '');
      const code = mapHttpErrorCode(res.status);
      await recordOutcome(false, code);
      return {
        status: res.status,
        body: {
          ok: false,
          provider: 'claude',
          code,
          message: scrubProviderSecrets(
            extractApiErrorMessage(errText, `Claude returned HTTP ${res.status}.`),
            secretsToScrub,
          ),
        },
      };
    }

    const modelsUrl =
      provider === 'groq'
        ? 'https://api.groq.com/openai/v1/models'
        : 'https://api.openai.com/v1/models';

    const res = await fetch(modelsUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(12_000),
    });

    if (res.ok) {
      await recordOutcome(true);
      return {
        status: 200,
        body: {
          ok: true,
          provider,
          model: cfg.model,
          message: `Connected to ${PROVIDER_META[provider].label} (${cfg.model}).`,
        },
      };
    }
    const errText = await res.text().catch(() => '');
    const code = mapHttpErrorCode(res.status);
    await recordOutcome(false, code);
    return {
      status: res.status,
      body: {
        ok: false,
        provider,
        code,
        message: scrubProviderSecrets(
          extractApiErrorMessage(
            errText,
            `${PROVIDER_META[provider].label} returned HTTP ${res.status}.`,
          ),
          secretsToScrub,
        ),
      },
    };
  } catch (err) {
    await recordOutcome(false, 'UNREACHABLE');
    return {
      status: 502,
      body: {
        ok: false,
        provider,
        code: 'UNREACHABLE',
        message: scrubProviderSecrets(
          err instanceof Error
            ? err.message
            : `${PROVIDER_META[provider].label} connection test failed.`,
          secretsToScrub,
        ),
      },
    };
  }
}

export function extractApiErrorMessage(raw: string, fallback: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  try {
    const parsed = JSON.parse(trimmed) as {
      error?: { message?: string } | string;
      message?: string;
    };
    if (typeof parsed.error === 'string' && parsed.error.trim()) return parsed.error.trim();
    if (typeof parsed.error === 'object' && parsed.error?.message) return parsed.error.message;
    if (typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message.trim();
  } catch {
    // non-JSON error
  }
  return trimmed.slice(0, 240);
}
