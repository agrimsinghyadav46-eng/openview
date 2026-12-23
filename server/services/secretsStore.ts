import { and, asc, eq, ne } from 'drizzle-orm';
import type {
  ProviderSecretSummary,
  SecretCategory,
  SecretUpsertRequest,
} from '../../shared/authTypes.js';
import { getDb, type AppDb } from '../db/client.js';
import { providerConfigs, type ProviderConfig } from '../db/schema.js';
import {
  decryptJson,
  encryptJson,
  isEncryptedEnvelope,
  maskSecret,
  type EncryptedEnvelope,
} from '../security/cryptoEnvelope.js';
import {
  assertPublicHttpsUrl,
  SsrfBlockedError,
  type DnsLookupFn,
} from '../security/ssrf.js';

export const VALID_SECRET_CATEGORIES: readonly SecretCategory[] = [
  'ai',
  'market_data',
  'broker',
  'webhook',
] as const;

const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const URL_CONFIG_KEYS = new Set(['webhookUrl', 'serverUrl', 'endpointUrl', 'baseUrl', 'url']);

export interface SecretMaterialPayload {
  apiKey?: string;
  apiSecret?: string;
  credentialsJson?: string;
}

export interface DecryptedProviderConfig {
  id: string;
  userId: string;
  providerId: string;
  category: SecretCategory;
  label: string;
  secrets: SecretMaterialPayload;
  maskedKey: string;
  hasSecret: boolean;
  baseUrl: string | null;
  model: string | null;
  config: Record<string, unknown>;
  enabled: boolean;
  isDefault: boolean;
  lastTestedAt: Date | null;
  lastTestStatus: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export class SecretsStoreError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(message: string, statusCode = 400, code = 'BAD_REQUEST') {
    super(message);
    this.name = 'SecretsStoreError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface SecretsDbOptions {
  db?: AppDb;
  dnsLookup?: DnsLookupFn;
}

export interface ExtendedSecretUpsertInput extends SecretUpsertRequest {
  credentialsJson?: string;
  clearSecret?: boolean;
}

export function isValidSecretCategory(value: unknown): value is SecretCategory {
  return (
    typeof value === 'string' &&
    (VALID_SECRET_CATEGORIES as readonly string[]).includes(value)
  );
}

export function resolveDefaultSecretLabel(category: SecretCategory, label?: string): string {
  const trimmed = label?.trim();
  if (trimmed) {
    return trimmed.slice(0, 64);
  }
  return category === 'ai' ? 'default' : category;
}

function buildEnvelopeAad(userId: string, providerId: string, label: string): string {
  return `tv-ultra:provider-secret:${userId}:${providerId}:${label}`;
}

export function toSecretSummary(row: ProviderConfig): ProviderSecretSummary {
  const hasEncrypted = isEncryptedEnvelope(row.encryptedSecret);
  return {
    id: row.id,
    providerId: row.providerId,
    category: row.category,
    label: row.label,
    hasSecret: hasEncrypted,
    maskedKey: hasEncrypted ? row.maskedKey : '',
    encrypted: hasEncrypted,
    baseUrl: row.baseUrl ?? null,
    model: row.model ?? null,
    config: (row.configJson ?? {}) as Record<string, unknown>,
    enabled: row.enabled,
    isDefault: row.isDefault,
    lastTestedAt: row.lastTestedAt ? row.lastTestedAt.toISOString() : null,
    lastTestStatus: row.lastTestStatus ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function decryptRowSecrets(row: ProviderConfig): SecretMaterialPayload {
  if (!isEncryptedEnvelope(row.encryptedSecret)) {
    return {};
  }
  const aad = buildEnvelopeAad(row.userId, row.providerId, row.label);
  return decryptJson<SecretMaterialPayload>(row.encryptedSecret, { aad });
}

function toDecryptedConfig(row: ProviderConfig): DecryptedProviderConfig {
  const secrets = decryptRowSecrets(row);
  const hasSecret = Boolean(
    secrets.apiKey?.trim() || secrets.apiSecret?.trim() || secrets.credentialsJson?.trim(),
  );
  return {
    id: row.id,
    userId: row.userId,
    providerId: row.providerId,
    category: row.category,
    label: row.label,
    secrets,
    maskedKey: row.maskedKey || '',
    hasSecret,
    baseUrl: row.baseUrl ?? null,
    model: row.model ?? null,
    config: (row.configJson ?? {}) as Record<string, unknown>,
    enabled: row.enabled,
    isDefault: row.isDefault,
    lastTestedAt: row.lastTestedAt ?? null,
    lastTestStatus: row.lastTestStatus ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

async function sanitizeAndValidateConfigUrls(
  config: Record<string, unknown>,
  dnsLookup?: DnsLookupFn,
): Promise<Record<string, unknown>> {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    // Never store raw secret keys inside unencrypted configJson
    if (
      key === 'apiKey' ||
      key === 'apiSecret' ||
      key === 'secret' ||
      key === 'credentialsJson' ||
      key === 'password'
    ) {
      continue;
    }
    if (URL_CONFIG_KEYS.has(key) && typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed) {
        const verified = await assertPublicHttpsUrl(
          trimmed,
          dnsLookup ? { lookup: dnsLookup } : undefined,
        );
        clean[key] = verified.normalized;
      } else {
        clean[key] = '';
      }
      continue;
    }
    clean[key] = value;
  }
  return clean;
}

export async function listUserSecrets(
  userId: string,
  opts?: { category?: SecretCategory; db?: AppDb },
): Promise<ProviderSecretSummary[]> {
  const db = opts?.db ?? getDb();
  const condition = opts?.category
    ? and(eq(providerConfigs.userId, userId), eq(providerConfigs.category, opts.category))
    : eq(providerConfigs.userId, userId);

  const rows = await db
    .select()
    .from(providerConfigs)
    .where(condition)
    .orderBy(asc(providerConfigs.category), asc(providerConfigs.providerId), asc(providerConfigs.label));

  return rows.map(toSecretSummary);
}

export async function getUserSecretById(
  userId: string,
  id: string,
  db: AppDb = getDb(),
): Promise<ProviderSecretSummary | null> {
  const [row] = await db
    .select()
    .from(providerConfigs)
    .where(and(eq(providerConfigs.id, id), eq(providerConfigs.userId, userId)))
    .limit(1);

  return row ? toSecretSummary(row) : null;
}

export async function getDecryptedProviderConfig(
  userId: string,
  providerId: string,
  opts?: { label?: string; category?: SecretCategory; db?: AppDb },
): Promise<DecryptedProviderConfig | null> {
  const db = opts?.db ?? getDb();
  const normalizedProvider = providerId.trim().toLowerCase();
  const targetLabel =
    opts?.label?.trim() ||
    (opts?.category ? resolveDefaultSecretLabel(opts.category) : 'default');

  const [exactRow] = await db
    .select()
    .from(providerConfigs)
    .where(
      and(
        eq(providerConfigs.userId, userId),
        eq(providerConfigs.providerId, normalizedProvider),
        eq(providerConfigs.label, targetLabel),
      ),
    )
    .limit(1);

  if (exactRow) {
    return toDecryptedConfig(exactRow);
  }

  // Fallback by category if label wasn't specified explicitly
  if (!opts?.label && opts?.category) {
    const [fallbackRow] = await db
      .select()
      .from(providerConfigs)
      .where(
        and(
          eq(providerConfigs.userId, userId),
          eq(providerConfigs.providerId, normalizedProvider),
          eq(providerConfigs.category, opts.category),
        ),
      )
      .limit(1);
    if (fallbackRow) {
      return toDecryptedConfig(fallbackRow);
    }
  }

  return null;
}

export async function listDecryptedProviderConfigs(
  userId: string,
  opts?: { category?: SecretCategory; db?: AppDb },
): Promise<DecryptedProviderConfig[]> {
  const db = opts?.db ?? getDb();
  const condition = opts?.category
    ? and(eq(providerConfigs.userId, userId), eq(providerConfigs.category, opts.category))
    : eq(providerConfigs.userId, userId);

  const rows = await db
    .select()
    .from(providerConfigs)
    .where(condition)
    .orderBy(asc(providerConfigs.providerId), asc(providerConfigs.label));

  return rows.map(toDecryptedConfig);
}

export async function upsertUserSecret(
  userId: string,
  input: ExtendedSecretUpsertInput,
  opts?: SecretsDbOptions,
): Promise<ProviderSecretSummary> {
  const db = opts?.db ?? getDb();
  const providerId = input.providerId?.trim().toLowerCase() ?? '';

  if (!providerId || !PROVIDER_ID_PATTERN.test(providerId)) {
    throw new SecretsStoreError(
      'Invalid providerId. Must be 1-64 alphanumeric characters (plus ., _, -).',
      400,
      'BAD_REQUEST',
    );
  }
  if (!isValidSecretCategory(input.category)) {
    throw new SecretsStoreError(
      'Invalid secret category. Expected ai, market_data, broker, or webhook.',
      400,
      'BAD_REQUEST',
    );
  }

  const label = resolveDefaultSecretLabel(input.category, input.label);

  // Validate baseUrl against SSRF when provided and non-empty
  let normalizedBaseUrl: string | null | undefined = undefined;
  if (input.baseUrl !== undefined) {
    const trimmedUrl = input.baseUrl.trim();
    if (!trimmedUrl) {
      normalizedBaseUrl = null;
    } else {
      const verified = await assertPublicHttpsUrl(
        trimmedUrl,
        opts?.dnsLookup ? { lookup: opts.dnsLookup } : undefined,
      );
      normalizedBaseUrl = verified.normalized;
    }
  }

  // Validate any URL fields inside config
  let validatedConfigPatch: Record<string, unknown> | undefined = undefined;
  if (input.config !== undefined) {
    if (!input.config || typeof input.config !== 'object' || Array.isArray(input.config)) {
      throw new SecretsStoreError('config must be a JSON object.', 400, 'BAD_REQUEST');
    }
    validatedConfigPatch = await sanitizeAndValidateConfigUrls(input.config, opts?.dnsLookup);
  }

  const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : undefined;
  const apiSecret = typeof input.apiSecret === 'string' ? input.apiSecret.trim() : undefined;
  const credentialsJson =
    typeof input.credentialsJson === 'string' ? input.credentialsJson.trim() : undefined;

  if (apiKey && apiKey.length > 4096) {
    throw new SecretsStoreError('apiKey exceeds maximum allowed length.', 400, 'BAD_REQUEST');
  }
  if (apiSecret && apiSecret.length > 4096) {
    throw new SecretsStoreError('apiSecret exceeds maximum allowed length.', 400, 'BAD_REQUEST');
  }
  if (credentialsJson && credentialsJson.length > 65_536) {
    throw new SecretsStoreError(
      'credentialsJson exceeds maximum allowed length.',
      400,
      'BAD_REQUEST',
    );
  }

  const aad = buildEnvelopeAad(userId, providerId, label);

  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(providerConfigs)
      .where(
        and(
          eq(providerConfigs.userId, userId),
          eq(providerConfigs.providerId, providerId),
          eq(providerConfigs.label, label),
        ),
      )
      .limit(1);

    let nextEnvelope: EncryptedEnvelope | null = existing?.encryptedSecret ?? null;
    let nextMaskedKey: string = existing?.maskedKey ?? '';

    if (input.clearSecret) {
      nextEnvelope = null;
      nextMaskedKey = '';
    } else {
      const hasNewSecretInput = Boolean(apiKey || apiSecret || credentialsJson);
      if (hasNewSecretInput) {
        const currentSecrets = existing ? decryptRowSecrets(existing) : {};
        const mergedSecrets: SecretMaterialPayload = {
          ...currentSecrets,
          ...(apiKey ? { apiKey } : {}),
          ...(apiSecret ? { apiSecret } : {}),
          ...(credentialsJson ? { credentialsJson } : {}),
        };
        nextEnvelope = encryptJson(mergedSecrets, { aad });
        const previewSource =
          mergedSecrets.apiKey || mergedSecrets.apiSecret || mergedSecrets.credentialsJson || '';
        nextMaskedKey = maskSecret(previewSource);
      }
    }

    const nextBaseUrl =
      normalizedBaseUrl !== undefined ? normalizedBaseUrl : (existing?.baseUrl ?? null);
    const nextModel =
      input.model !== undefined
        ? input.model.trim() || null
        : (existing?.model ?? null);
    const nextConfigJson: Record<string, unknown> = validatedConfigPatch
      ? { ...((existing?.configJson ?? {}) as Record<string, unknown>), ...validatedConfigPatch }
      : ((existing?.configJson ?? {}) as Record<string, unknown>);
    const nextEnabled =
      input.enabled !== undefined ? Boolean(input.enabled) : (existing?.enabled ?? true);
    const nextIsDefault =
      input.isDefault !== undefined ? Boolean(input.isDefault) : (existing?.isDefault ?? false);

    if (nextIsDefault) {
      await tx
        .update(providerConfigs)
        .set({ isDefault: false, updatedAt: new Date() })
        .where(
          and(
            eq(providerConfigs.userId, userId),
            eq(providerConfigs.category, input.category),
            ...(existing ? [ne(providerConfigs.id, existing.id)] : []),
          ),
        );
    }

    const now = new Date();
    let saved: ProviderConfig;

    if (existing) {
      const [updated] = await tx
        .update(providerConfigs)
        .set({
          category: input.category,
          encryptedSecret: nextEnvelope,
          maskedKey: nextMaskedKey,
          baseUrl: nextBaseUrl,
          model: nextModel,
          configJson: nextConfigJson,
          enabled: nextEnabled,
          isDefault: nextIsDefault,
          updatedAt: now,
        })
        .where(and(eq(providerConfigs.id, existing.id), eq(providerConfigs.userId, userId)))
        .returning();
      saved = updated;
    } else {
      const [inserted] = await tx
        .insert(providerConfigs)
        .values({
          userId,
          providerId,
          category: input.category,
          label,
          encryptedSecret: nextEnvelope,
          maskedKey: nextMaskedKey,
          baseUrl: nextBaseUrl,
          model: nextModel,
          configJson: nextConfigJson,
          enabled: nextEnabled,
          isDefault: nextIsDefault,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      saved = inserted;
    }

    return toSecretSummary(saved);
  });
}

export async function deleteUserSecretById(
  userId: string,
  id: string,
  db: AppDb = getDb(),
): Promise<boolean> {
  const deleted = await db
    .delete(providerConfigs)
    .where(and(eq(providerConfigs.id, id), eq(providerConfigs.userId, userId)))
    .returning({ id: providerConfigs.id });

  return deleted.length > 0;
}

export async function deleteUserSecretByProvider(
  userId: string,
  providerId: string,
  label = 'default',
  db: AppDb = getDb(),
): Promise<boolean> {
  const deleted = await db
    .delete(providerConfigs)
    .where(
      and(
        eq(providerConfigs.userId, userId),
        eq(providerConfigs.providerId, providerId.trim().toLowerCase()),
        eq(providerConfigs.label, label),
      ),
    )
    .returning({ id: providerConfigs.id });

  return deleted.length > 0;
}

export async function recordSecretTestStatus(
  userId: string,
  providerId: string,
  statusText: string,
  opts?: { label?: string; db?: AppDb },
): Promise<void> {
  const db = opts?.db ?? getDb();
  const label = opts?.label ?? 'default';
  await db
    .update(providerConfigs)
    .set({
      lastTestedAt: new Date(),
      lastTestStatus: statusText.slice(0, 64),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(providerConfigs.userId, userId),
        eq(providerConfigs.providerId, providerId.trim().toLowerCase()),
        eq(providerConfigs.label, label),
      ),
    );
}

export { SsrfBlockedError };
