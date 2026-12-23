import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  BigQueryAuthMethod,
  BigQueryConfig,
  BigQueryMode,
  ByokConfig,
  ConnectionsUpdateRequest,
  DeepSeekConfig,
  GeminiAuthMode,
  GeminiConfig,
  GeminiModel,
  MaskedBigQueryConfig,
  MaskedByokConfig,
  MaskedConnectionsResponse,
  MaskedDeepSeekConfig,
  MaskedGeminiConfig,
  MaskedOpenCodeConfig,
  OpenCodeAuthMode,
  OpenCodeConfig,
} from '../../shared/types.js';
import { getDb, type AppDb } from '../db/client.js';
import { maskSecret as envelopeMaskSecret, redactSecretsForLogs } from '../security/cryptoEnvelope.js';
import {
  assertPublicHttpsUrl,
  SsrfBlockedError,
  type DnsLookupFn,
} from '../security/ssrf.js';
import {
  getDecryptedProviderConfig,
  listDecryptedProviderConfigs,
  upsertUserSecret,
  type DecryptedProviderConfig,
} from './secretsStore.js';

export class ConnectionConfigError extends Error {
  readonly statusCode = 400;
  readonly code = 'BAD_REQUEST';

  constructor(message: string) {
    super(message);
    this.name = 'ConnectionConfigError';
  }
}

export interface StoredConnectionsState {
  deepseek: DeepSeekConfig;
  opencode: OpenCodeConfig;
  byok: ByokConfig;
  gemini: GeminiConfig;
  bigquery: BigQueryConfig;
}

const VALID_OPENCODE_AUTH_MODES: ReadonlySet<OpenCodeAuthMode> = new Set([
  'none',
  'basic',
  'bearer',
]);

const VALID_GEMINI_AUTH_MODES: ReadonlySet<GeminiAuthMode> = new Set([
  'apiKey',
  'envKey',
  'vertexai',
]);

const VALID_GEMINI_MODELS: ReadonlySet<GeminiModel> = new Set([
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-4-argon',
  'gemini-3.1-flash-lite',
]);

const VALID_BQ_MODES: ReadonlySet<BigQueryMode> = new Set(['sandbox', 'live']);

const VALID_BQ_AUTH_METHODS: ReadonlySet<BigQueryAuthMethod> = new Set([
  'adc',
  'serviceAccountPath',
  'serviceAccountJson',
  'serviceAccount',
]);

const connectionsContextStorage = new AsyncLocalStorage<StoredConnectionsState>();

function createDefaultState(): StoredConnectionsState {
  return {
    deepseek: {
      enabled: Boolean(process.env.DEEPSEEK_API_KEY?.trim()),
      apiKey: process.env.DEEPSEEK_API_KEY?.trim() ?? '',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
    },
    opencode: {
      enabled: false,
      serverUrl: '',
      authMode: 'none',
      username: 'opencode',
      secret: '',
      providerId: '',
      modelId: '',
      timeoutMs: 60_000,
    },
    byok: {
      enabled: false,
      providerName: 'OpenRouter / Custom',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: '',
      model: 'deepseek/deepseek-chat',
    },
    gemini: {
      enabled: Boolean(process.env.GEMINI_API_KEY?.trim()),
      authMode: 'envKey',
      apiKey: '',
      baseUrl: '',
      apiVersion: 'v1beta',
      model: 'gemini-4-hydrogen',
      vertexProject: '',
      vertexLocation: 'us-central1',
    },
    bigquery: {
      mode: 'sandbox',
      projectId: '',
      datasetId: 'market_analytics',
      tableId: 'ohlcv_bars',
      location: 'US',
      authMethod: 'adc',
      credentialsPath: '',
      credentialsJson: '',
      connectionId: 'DEFAULT',
      maxBytesBilled: 1_073_741_824,
    },
  };
}

export function maskSecret(secret?: string): string {
  return envelopeMaskSecret(secret);
}

export async function validatePublicConnectionUrl(
  rawUrl: string,
  fieldName: string,
  dnsLookup?: DnsLookupFn,
): Promise<string> {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const verified = await assertPublicHttpsUrl(
      trimmed,
      dnsLookup ? { lookup: dnsLookup } : undefined,
    );
    return verified.normalized;
  } catch (err) {
    if (err instanceof SsrfBlockedError) {
      throw new ConnectionConfigError(`Invalid URL for ${fieldName}: ${err.message}`);
    }
    throw new ConnectionConfigError(
      `Invalid URL for ${fieldName}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export function scrubSecrets(text: string): string {
  if (!text) return text;
  const ctx = connectionsContextStorage.getStore();
  const extraSecrets: string[] = [];

  if (ctx) {
    if (ctx.deepseek.apiKey?.trim()) extraSecrets.push(ctx.deepseek.apiKey.trim());
    if (ctx.opencode.secret?.trim()) extraSecrets.push(ctx.opencode.secret.trim());
    if (ctx.byok.apiKey?.trim()) extraSecrets.push(ctx.byok.apiKey.trim());
    if (ctx.gemini.apiKey?.trim()) extraSecrets.push(ctx.gemini.apiKey.trim());
    if (ctx.bigquery.credentialsJson?.trim()) {
      extraSecrets.push(ctx.bigquery.credentialsJson.trim());
    }
  }
  const envDeepseek = process.env.DEEPSEEK_API_KEY?.trim();
  if (envDeepseek) extraSecrets.push(envDeepseek);
  const envGemini = process.env.GEMINI_API_KEY?.trim();
  if (envGemini) extraSecrets.push(envGemini);
  const envGoogle = process.env.GOOGLE_API_KEY?.trim();
  if (envGoogle) extraSecrets.push(envGoogle);

  return redactSecretsForLogs(text, extraSecrets);
}

function hydrateStateFromRows(rows: DecryptedProviderConfig[]): StoredConnectionsState {
  const state = createDefaultState();
  const byProvider = new Map<string, DecryptedProviderConfig>();
  for (const row of rows) {
    const key = `${row.category}:${row.providerId}`;
    if (!byProvider.has(key) || row.label === 'default') {
      byProvider.set(key, row);
    }
  }

  const ds = byProvider.get('ai:deepseek');
  if (ds) {
    state.deepseek = {
      enabled: ds.enabled,
      apiKey: ds.secrets.apiKey ?? state.deepseek.apiKey,
      baseUrl: ds.baseUrl || state.deepseek.baseUrl,
      model: ds.model || state.deepseek.model,
    };
  }

  const oc = byProvider.get('ai:opencode');
  if (oc) {
    const cfg = oc.config;
    const authMode =
      typeof cfg.authMode === 'string' && VALID_OPENCODE_AUTH_MODES.has(cfg.authMode as OpenCodeAuthMode)
        ? (cfg.authMode as OpenCodeAuthMode)
        : 'none';
    state.opencode = {
      enabled: oc.enabled,
      serverUrl: oc.baseUrl || '',
      authMode,
      username: typeof cfg.username === 'string' && cfg.username.trim() ? cfg.username : 'opencode',
      secret: oc.secrets.apiKey ?? oc.secrets.apiSecret ?? '',
      providerId: typeof cfg.providerId === 'string' ? cfg.providerId : '',
      modelId: typeof cfg.modelId === 'string' ? cfg.modelId : '',
      timeoutMs: typeof cfg.timeoutMs === 'number' ? cfg.timeoutMs : 60_000,
    };
  }

  const byok = byProvider.get('ai:byok');
  if (byok) {
    const cfg = byok.config;
    state.byok = {
      enabled: byok.enabled,
      providerName:
        typeof cfg.providerName === 'string' && cfg.providerName.trim()
          ? cfg.providerName
          : state.byok.providerName,
      baseUrl: byok.baseUrl || state.byok.baseUrl,
      apiKey: byok.secrets.apiKey ?? '',
      model: byok.model || state.byok.model,
    };
  }

  const gem = byProvider.get('ai:gemini');
  if (gem) {
    const cfg = gem.config;
    const authMode =
      typeof cfg.authMode === 'string' && VALID_GEMINI_AUTH_MODES.has(cfg.authMode as GeminiAuthMode)
        ? (cfg.authMode as GeminiAuthMode)
        : gem.secrets.apiKey
          ? 'apiKey'
          : 'envKey';
    const model =
      gem.model && VALID_GEMINI_MODELS.has(gem.model as GeminiModel)
        ? (gem.model as GeminiModel)
        : state.gemini.model;
    state.gemini = {
      enabled: gem.enabled,
      authMode,
      apiKey: gem.secrets.apiKey ?? '',
      baseUrl: gem.baseUrl || '',
      apiVersion: cfg.apiVersion === 'v1' ? 'v1' : 'v1beta',
      model,
      vertexProject: typeof cfg.vertexProject === 'string' ? cfg.vertexProject : '',
      vertexLocation:
        typeof cfg.vertexLocation === 'string' && cfg.vertexLocation.trim()
          ? cfg.vertexLocation
          : 'us-central1',
    };
  }

  const bq = byProvider.get('market_data:bigquery');
  if (bq) {
    const cfg = bq.config;
    state.bigquery = {
      mode: cfg.mode === 'live' ? 'live' : 'sandbox',
      projectId: typeof cfg.projectId === 'string' ? cfg.projectId : '',
      datasetId:
        typeof cfg.datasetId === 'string' && cfg.datasetId.trim()
          ? cfg.datasetId
          : 'market_analytics',
      tableId:
        typeof cfg.tableId === 'string' && cfg.tableId.trim() ? cfg.tableId : 'ohlcv_bars',
      location: typeof cfg.location === 'string' && cfg.location.trim() ? cfg.location : 'US',
      authMethod:
        typeof cfg.authMethod === 'string' &&
        VALID_BQ_AUTH_METHODS.has(cfg.authMethod as BigQueryAuthMethod)
          ? (cfg.authMethod as BigQueryAuthMethod)
          : 'adc',
      credentialsPath: typeof cfg.credentialsPath === 'string' ? cfg.credentialsPath : '',
      credentialsJson: bq.secrets.credentialsJson ?? '',
      connectionId:
        typeof cfg.connectionId === 'string' && cfg.connectionId.trim()
          ? cfg.connectionId
          : 'DEFAULT',
      maxBytesBilled:
        typeof cfg.maxBytesBilled === 'number' && Number.isFinite(cfg.maxBytesBilled)
          ? cfg.maxBytesBilled
          : 1_073_741_824,
    };
  }

  return state;
}

export function maskConnectionsState(state: StoredConnectionsState): MaskedConnectionsResponse {
  const dsKey = state.deepseek.apiKey ?? '';
  const deepseek: MaskedDeepSeekConfig = {
    enabled: state.deepseek.enabled,
    hasApiKey: dsKey.trim().length > 0,
    apiKeyPreview: maskSecret(dsKey),
    baseUrl: state.deepseek.baseUrl,
    model: state.deepseek.model,
  };

  const ocSecret = state.opencode.secret ?? '';
  const ocMasked = maskSecret(ocSecret);
  const opencode: MaskedOpenCodeConfig = {
    enabled: state.opencode.enabled,
    serverUrl: state.opencode.serverUrl,
    authMode: state.opencode.authMode,
    username: state.opencode.username,
    hasSecret: ocSecret.trim().length > 0,
    secretPreview: ocMasked,
    secretMasked: ocMasked,
    providerId: state.opencode.providerId,
    modelId: state.opencode.modelId,
    timeoutMs: state.opencode.timeoutMs,
  };

  const byokKey = state.byok.apiKey ?? '';
  const byok: MaskedByokConfig = {
    enabled: state.byok.enabled,
    providerName: state.byok.providerName,
    baseUrl: state.byok.baseUrl,
    hasApiKey: byokKey.trim().length > 0,
    apiKeyPreview: maskSecret(byokKey),
    model: state.byok.model,
  };

  const gemKey = state.gemini.apiKey ?? '';
  const gemMasked = maskSecret(gemKey);
  const gemini: MaskedGeminiConfig = {
    enabled: state.gemini.enabled,
    authMode: state.gemini.authMode,
    hasApiKey: gemKey.trim().length > 0,
    apiKeyPreview: gemMasked,
    apiKeyMasked: gemMasked,
    baseUrl: state.gemini.baseUrl,
    apiVersion: state.gemini.apiVersion,
    model: state.gemini.model,
    vertexProject: state.gemini.vertexProject,
    vertexLocation: state.gemini.vertexLocation,
  };

  const bqCreds = state.bigquery.credentialsJson ?? '';
  const hasCredsJson = bqCreds.trim().length > 0;
  const hasCredsPath = Boolean(state.bigquery.credentialsPath?.trim());
  const bigquery: MaskedBigQueryConfig = {
    mode: state.bigquery.mode,
    projectId: state.bigquery.projectId,
    datasetId: state.bigquery.datasetId,
    tableId: state.bigquery.tableId,
    location: state.bigquery.location,
    authMethod: state.bigquery.authMethod,
    credentialsPath: state.bigquery.credentialsPath,
    hasCredentialsJson: hasCredsJson,
    hasCredentials: hasCredsJson || hasCredsPath,
    credentialsPreview: maskSecret(bqCreds),
    connectionId: state.bigquery.connectionId,
    maxBytesBilled: state.bigquery.maxBytesBilled,
  };

  return { deepseek, opencode, byok, gemini, bigquery };
}

/**
 * Loads the authenticated user's decrypted connections state from PostgreSQL
 * (`provider_configs` via AES-256-GCM envelope decryption).
 */
export async function getRawConnectionsConfigForUser(
  userId: string,
  db: AppDb = getDb(),
): Promise<StoredConnectionsState> {
  const rows = await listDecryptedProviderConfigs(userId, { db });
  return hydrateStateFromRows(rows);
}

/**
 * Returns the masked connections snapshot for the authenticated user.
 * Raw API keys and credentials are NEVER returned.
 */
export async function getMaskedConnectionsConfigForUser(
  userId: string,
  db: AppDb = getDb(),
): Promise<MaskedConnectionsResponse> {
  const raw = await getRawConnectionsConfigForUser(userId, db);
  return maskConnectionsState(raw);
}

/**
 * Updates one or more connection blocks for the authenticated user, enforcing
 * strict SSRF protection on custom URLs and AES-256-GCM encryption at rest.
 */
export async function updateConnectionsConfigForUser(
  userId: string,
  patch: ConnectionsUpdateRequest,
  opts?: { db?: AppDb; dnsLookup?: DnsLookupFn },
): Promise<MaskedConnectionsResponse> {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new ConnectionConfigError('Request body must be a JSON object.');
  }

  const db = opts?.db ?? getDb();
  const dnsLookup = opts?.dnsLookup;
  const current = await getRawConnectionsConfigForUser(userId, db);

  if (patch.deepseek) {
    const p = patch.deepseek;
    const enabled = p.enabled !== undefined ? Boolean(p.enabled) : current.deepseek.enabled;
    const baseUrl =
      p.baseUrl !== undefined
        ? (await validatePublicConnectionUrl(p.baseUrl, 'deepseek.baseUrl', dnsLookup)) ||
          'https://api.deepseek.com'
        : current.deepseek.baseUrl;
    const model =
      p.model !== undefined ? String(p.model).trim() || 'deepseek-chat' : current.deepseek.model;
    const apiKey = p.apiKey !== undefined ? String(p.apiKey).trim() : undefined;

    await upsertUserSecret(
      userId,
      {
        providerId: 'deepseek',
        category: 'ai',
        label: 'default',
        enabled,
        baseUrl,
        model,
        ...(apiKey ? { apiKey } : {}),
        ...(p.apiKey === '' ? { clearSecret: true } : {}),
      },
      { db, dnsLookup },
    );
  }

  if (patch.byok) {
    const p = patch.byok;
    const enabled = p.enabled !== undefined ? Boolean(p.enabled) : current.byok.enabled;
    const providerName =
      p.providerName !== undefined
        ? String(p.providerName).trim() || 'Custom API'
        : current.byok.providerName;
    const baseUrl =
      p.baseUrl !== undefined
        ? (await validatePublicConnectionUrl(p.baseUrl, 'byok.baseUrl', dnsLookup)) ||
          'https://openrouter.ai/api/v1'
        : current.byok.baseUrl;
    const model =
      p.model !== undefined ? String(p.model).trim() || 'gpt-4o-mini' : current.byok.model;
    const apiKey = p.apiKey !== undefined ? String(p.apiKey).trim() : undefined;

    await upsertUserSecret(
      userId,
      {
        providerId: 'byok',
        category: 'ai',
        label: 'default',
        enabled,
        baseUrl,
        model,
        config: { providerName },
        ...(apiKey ? { apiKey } : {}),
        ...(p.apiKey === '' ? { clearSecret: true } : {}),
      },
      { db, dnsLookup },
    );
  }

  if (patch.opencode) {
    const p = patch.opencode;
    let authMode = current.opencode.authMode;
    if (p.authMode !== undefined) {
      if (!VALID_OPENCODE_AUTH_MODES.has(p.authMode)) {
        throw new ConnectionConfigError(`Invalid OpenCode authMode "${String(p.authMode)}".`);
      }
      authMode = p.authMode;
    }

    let serverUrl = current.opencode.serverUrl;
    if (p.serverUrl !== undefined) {
      serverUrl = await validatePublicConnectionUrl(p.serverUrl, 'opencode.serverUrl', dnsLookup);
    }

    let timeoutMs = current.opencode.timeoutMs ?? 60_000;
    if (p.timeoutMs !== undefined) {
      const n = Number(p.timeoutMs);
      if (!Number.isFinite(n) || n < 200 || n > 120_000) {
        throw new ConnectionConfigError('opencode.timeoutMs must be between 200 and 120000.');
      }
      timeoutMs = Math.round(n);
    }

    const enabled = p.enabled !== undefined ? Boolean(p.enabled) : current.opencode.enabled;
    const username =
      p.username !== undefined
        ? String(p.username).trim() || 'opencode'
        : current.opencode.username || 'opencode';
    const providerId =
      p.providerId !== undefined ? String(p.providerId).trim() : current.opencode.providerId || '';
    const modelId =
      p.modelId !== undefined ? String(p.modelId).trim() : current.opencode.modelId || '';
    const secret = p.secret !== undefined ? String(p.secret).trim() : undefined;

    await upsertUserSecret(
      userId,
      {
        providerId: 'opencode',
        category: 'ai',
        label: 'default',
        enabled,
        baseUrl: serverUrl,
        config: { authMode, username, providerId, modelId, timeoutMs },
        ...(secret ? { apiKey: secret } : {}),
        ...(p.secret === '' ? { clearSecret: true } : {}),
      },
      { db, dnsLookup },
    );
  }

  if (patch.gemini) {
    const p = patch.gemini;
    let authMode = current.gemini.authMode;
    if (p.authMode !== undefined) {
      if (!VALID_GEMINI_AUTH_MODES.has(p.authMode)) {
        throw new ConnectionConfigError(`Invalid Gemini authMode "${String(p.authMode)}".`);
      }
      authMode = p.authMode;
    }

    let model = current.gemini.model;
    if (p.model !== undefined) {
      if (!VALID_GEMINI_MODELS.has(p.model)) {
        throw new ConnectionConfigError(`Invalid Gemini model "${String(p.model)}".`);
      }
      model = p.model;
    }

    let baseUrl = current.gemini.baseUrl ?? '';
    if (p.baseUrl !== undefined) {
      baseUrl = await validatePublicConnectionUrl(p.baseUrl, 'gemini.baseUrl', dnsLookup);
    }

    let apiVersion: 'v1beta' | 'v1' = current.gemini.apiVersion ?? 'v1beta';
    if (p.apiVersion !== undefined) {
      if (p.apiVersion !== 'v1beta' && p.apiVersion !== 'v1') {
        throw new ConnectionConfigError('gemini.apiVersion must be "v1beta" or "v1".');
      }
      apiVersion = p.apiVersion;
    }

    const enabled = p.enabled !== undefined ? Boolean(p.enabled) : current.gemini.enabled;
    const vertexProject =
      p.vertexProject !== undefined
        ? String(p.vertexProject).trim()
        : current.gemini.vertexProject || '';
    const vertexLocation =
      p.vertexLocation !== undefined
        ? String(p.vertexLocation).trim() || 'us-central1'
        : current.gemini.vertexLocation || 'us-central1';
    const apiKey = p.apiKey !== undefined ? String(p.apiKey).trim() : undefined;

    await upsertUserSecret(
      userId,
      {
        providerId: 'gemini',
        category: 'ai',
        label: 'default',
        enabled,
        baseUrl,
        model,
        config: { authMode, apiVersion, vertexProject, vertexLocation },
        ...(apiKey ? { apiKey } : {}),
        ...(p.apiKey === '' ? { clearSecret: true } : {}),
      },
      { db, dnsLookup },
    );
  }

  if (patch.bigquery) {
    const p = patch.bigquery;
    let mode = current.bigquery.mode;
    if (p.mode !== undefined) {
      if (!VALID_BQ_MODES.has(p.mode)) {
        throw new ConnectionConfigError(
          `Invalid BigQuery mode "${String(p.mode)}". Expected "sandbox" or "live".`,
        );
      }
      mode = p.mode;
    }

    let authMethod = current.bigquery.authMethod ?? 'adc';
    if (p.authMethod !== undefined) {
      if (!VALID_BQ_AUTH_METHODS.has(p.authMethod)) {
        throw new ConnectionConfigError(`Invalid BigQuery authMethod "${String(p.authMethod)}".`);
      }
      authMethod = p.authMethod;
    }

    let credentialsJson: string | undefined;
    if (p.credentialsJson !== undefined) {
      const trimmedJson = String(p.credentialsJson).trim();
      if (trimmedJson.length > 0) {
        try {
          JSON.parse(trimmedJson);
        } catch {
          throw new ConnectionConfigError('bigquery.credentialsJson must be valid JSON.');
        }
      }
      credentialsJson = trimmedJson;
    }

    let maxBytesBilled = current.bigquery.maxBytesBilled ?? 1_073_741_824;
    if (p.maxBytesBilled !== undefined) {
      const n = Number(p.maxBytesBilled);
      if (!Number.isFinite(n) || n <= 0) {
        throw new ConnectionConfigError('bigquery.maxBytesBilled must be a positive number.');
      }
      maxBytesBilled = Math.round(n);
    }

    const projectId =
      p.projectId !== undefined ? String(p.projectId).trim() : current.bigquery.projectId || '';
    const datasetId =
      p.datasetId !== undefined
        ? String(p.datasetId).trim() || 'market_analytics'
        : current.bigquery.datasetId || 'market_analytics';
    const tableId =
      p.tableId !== undefined
        ? String(p.tableId).trim() || 'ohlcv_bars'
        : current.bigquery.tableId || 'ohlcv_bars';
    const location =
      p.location !== undefined
        ? String(p.location).trim() || 'US'
        : current.bigquery.location || 'US';
    const credentialsPath =
      p.credentialsPath !== undefined
        ? String(p.credentialsPath).trim()
        : current.bigquery.credentialsPath || '';
    const connectionId =
      p.connectionId !== undefined
        ? String(p.connectionId).trim() || 'DEFAULT'
        : current.bigquery.connectionId || 'DEFAULT';

    await upsertUserSecret(
      userId,
      {
        providerId: 'bigquery',
        category: 'market_data',
        label: 'market_data',
        enabled: true,
        config: {
          mode,
          projectId,
          datasetId,
          tableId,
          location,
          authMethod,
          credentialsPath,
          connectionId,
          maxBytesBilled,
        },
        ...(credentialsJson ? { credentialsJson } : {}),
        ...(credentialsJson === '' ? { clearSecret: true } : {}),
      },
      { db, dnsLookup },
    );
  }

  return getMaskedConnectionsConfigForUser(userId, db);
}

/**
 * Runs an async callback with the authenticated user's decrypted connections
 * bound into AsyncLocalStorage, allowing downstream sync readers like
 * strategyCompiler.ts to read per-user credentials safely with zero shared state.
 */
export async function runWithUserConnectionsContext<T>(
  userId: string,
  fn: () => Promise<T>,
  db: AppDb = getDb(),
): Promise<T> {
  const userState = await getRawConnectionsConfigForUser(userId, db);
  return connectionsContextStorage.run(userState, fn);
}

/**
 * Backward-compatible synchronous accessor: returns the request-scoped user's
 * decrypted connections when invoked inside `runWithUserConnectionsContext`, or
 * safe env-only defaults otherwise (never cross-tenant mutable global state).
 */
export function getRawConnectionsConfig(): StoredConnectionsState {
  const scoped = connectionsContextStorage.getStore();
  if (scoped) {
    return {
      deepseek: { ...scoped.deepseek },
      opencode: { ...scoped.opencode },
      byok: { ...scoped.byok },
      gemini: { ...scoped.gemini },
      bigquery: { ...scoped.bigquery },
    };
  }
  return createDefaultState();
}

export function getMaskedConnectionsConfig(): MaskedConnectionsResponse {
  return maskConnectionsState(getRawConnectionsConfig());
}

export async function hasUserConnectionSecret(
  userId: string,
  providerId: string,
  db: AppDb = getDb(),
): Promise<boolean> {
  const row = await getDecryptedProviderConfig(userId, providerId, { db });
  return Boolean(row?.hasSecret);
}
