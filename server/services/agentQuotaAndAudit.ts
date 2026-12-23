import crypto from 'node:crypto';
import { and, desc, eq, gte, lt } from 'drizzle-orm';
import type {
  AgentAuditLogDto,
  AgentQuotaSummary,
  AgentSessionDetail,
  AgentSessionMessage,
  AgentSessionSummary,
  PendingAgentAction,
  PendingAgentActionKind,
} from '../../shared/agentTypes.js';
import { getCacheBus, type CacheBus } from '../cache/redisBus.js';
import { getDb, type AppDb } from '../db/client.js';
import {
  agentAuditLogs,
  agentSessions,
  users,
  type AgentAuditLog,
  type AgentSession,
} from '../db/schema.js';
import { redactSecretsForLogs } from '../security/cryptoEnvelope.js';

export const DEFAULT_DAILY_TOKEN_QUOTA = 250_000;
export const PENDING_ACTION_TTL_SECONDS = 15 * 60; // 15 minutes
export const PENDING_ACTION_CACHE_PREFIX = 'agent:confirm:';
const PENDING_ACTION_LOCK_PREFIX = 'agent:confirm:lock:';
const RESOLVED_ACTION_RETENTION_SECONDS = 5 * 60;
const MAX_STORED_SESSION_MESSAGES = 200;

// ============================================================================
// Structured Errors
// ============================================================================

export class AgentQuotaExceededError extends Error {
  readonly statusCode = 429;
  readonly code = 'QUOTA_EXCEEDED';
  readonly quota: AgentQuotaSummary;

  constructor(quota: AgentQuotaSummary, message?: string) {
    super(
      message ??
        `Daily AI token quota exceeded (${quota.tokensUsedToday.toLocaleString()} / ${quota.dailyTokenQuota.toLocaleString()} tokens used today). Resets at ${quota.resetsAt}.`,
    );
    this.name = 'AgentQuotaExceededError';
    this.quota = quota;
  }
}

export class AgentServiceError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    statusCode = 400,
    code = 'BAD_REQUEST',
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AgentServiceError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

// ============================================================================
// Token Cost Estimation (USD per 1M input / output tokens)
// ============================================================================

interface ModelRatePerMillion {
  inputUsd: number;
  outputUsd: number;
}

function resolveModelPricing(providerId: string, model: string): ModelRatePerMillion {
  const p = providerId.toLowerCase();
  const m = model.toLowerCase();

  if (p === 'gemini') {
    if (m.includes('lite') || m.includes('flash')) {
      return { inputUsd: 0.15, outputUsd: 0.6 };
    }
    return { inputUsd: 1.25, outputUsd: 5.0 };
  }
  if (p === 'claude' || p === 'anthropic') {
    if (m.includes('haiku')) return { inputUsd: 0.8, outputUsd: 4.0 };
    if (m.includes('opus')) return { inputUsd: 15.0, outputUsd: 75.0 };
    return { inputUsd: 3.0, outputUsd: 15.0 };
  }
  if (p === 'openai') {
    if (m.includes('mini')) return { inputUsd: 0.15, outputUsd: 0.6 };
    if (m.includes('o3')) return { inputUsd: 1.1, outputUsd: 4.4 };
    return { inputUsd: 2.5, outputUsd: 10.0 };
  }
  if (p === 'groq') {
    if (m.includes('8b')) return { inputUsd: 0.05, outputUsd: 0.08 };
    return { inputUsd: 0.59, outputUsd: 0.79 };
  }
  // OpenCode or custom provider
  return { inputUsd: 0.5, outputUsd: 1.5 };
}

export function estimateTokenCostUsd(
  providerId: string,
  model: string,
  tokensIn: number,
  tokensOut: number,
): number {
  const safeIn = Number.isFinite(tokensIn) && tokensIn > 0 ? tokensIn : 0;
  const safeOut = Number.isFinite(tokensOut) && tokensOut > 0 ? tokensOut : 0;
  const rate = resolveModelPricing(providerId, model);
  const raw = (safeIn / 1_000_000) * rate.inputUsd + (safeOut / 1_000_000) * rate.outputUsd;
  return Math.round(raw * 1_000_000) / 1_000_000;
}

/** Rough token estimator (~4 chars per token) when a provider omits usage metadata. */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

// ============================================================================
// UTC Daily Quota Aggregation & Enforcement
// ============================================================================

export function getUtcDayBounds(now: Date = new Date()): {
  startOfUtcDay: Date;
  nextUtcDay: Date;
  resetsAt: string;
} {
  const startOfUtcDay = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0),
  );
  const nextUtcDay = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0),
  );
  return {
    startOfUtcDay,
    nextUtcDay,
    resetsAt: nextUtcDay.toISOString(),
  };
}

export async function getUserQuotaSummary(
  userId: string,
  db: AppDb = getDb(),
  now: Date = new Date(),
): Promise<AgentQuotaSummary> {
  const [userRow] = await db
    .select({ dailyTokenQuota: users.dailyTokenQuota })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  const dailyTokenQuota =
    typeof userRow?.dailyTokenQuota === 'number' && userRow.dailyTokenQuota >= 0
      ? userRow.dailyTokenQuota
      : DEFAULT_DAILY_TOKEN_QUOTA;

  const { startOfUtcDay, nextUtcDay, resetsAt } = getUtcDayBounds(now);

  const todaysLogs = await db
    .select({
      providerId: agentAuditLogs.providerId,
      model: agentAuditLogs.model,
      tokensIn: agentAuditLogs.tokensIn,
      tokensOut: agentAuditLogs.tokensOut,
    })
    .from(agentAuditLogs)
    .where(
      and(
        eq(agentAuditLogs.userId, userId),
        gte(agentAuditLogs.createdAt, startOfUtcDay),
        lt(agentAuditLogs.createdAt, nextUtcDay),
      ),
    );

  let tokensUsedToday = 0;
  let estimatedCostUsdToday = 0;

  for (const row of todaysLogs) {
    const tIn = Math.max(0, Number(row.tokensIn) || 0);
    const tOut = Math.max(0, Number(row.tokensOut) || 0);
    tokensUsedToday += tIn + tOut;
    estimatedCostUsdToday += estimateTokenCostUsd(row.providerId, row.model, tIn, tOut);
  }

  return {
    dailyTokenQuota,
    tokensUsedToday,
    tokensRemaining: Math.max(0, dailyTokenQuota - tokensUsedToday),
    estimatedCostUsdToday: Math.round(estimatedCostUsdToday * 1_000_000) / 1_000_000,
    resetsAt,
  };
}

export async function assertUserWithinQuota(
  userId: string,
  db: AppDb = getDb(),
): Promise<AgentQuotaSummary> {
  const quota = await getUserQuotaSummary(userId, db);
  if (quota.tokensUsedToday >= quota.dailyTokenQuota) {
    throw new AgentQuotaExceededError(quota);
  }
  return quota;
}

// ============================================================================
// Structured Audit Logging (Secret-Redacted)
// ============================================================================

export interface RecordAgentAuditLogInput {
  sessionId?: string | null;
  userId: string;
  providerId: string;
  model: string;
  toolName: string;
  argsSummary?: Record<string, unknown>;
  resultStatus: string;
  requiresConfirmation?: boolean;
  confirmedByUser?: boolean;
  tokensIn?: number;
  tokensOut?: number;
  latencyMs?: number;
  extraSecretsToRedact?: readonly string[];
}

function truncateDeep(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value.length > 600 ? `${value.slice(0, 600)}…[truncated]` : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= 4) return '[nested]';
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => truncateDeep(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>).slice(0, 30);
    for (const [k, v] of entries) {
      out[k] = truncateDeep(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

export function sanitizeArgsSummary(
  args: Record<string, unknown> | undefined,
  extraSecrets?: readonly string[],
): Record<string, unknown> {
  if (!args || typeof args !== 'object') return {};
  const redacted = redactSecretsForLogs(args, extraSecrets);
  const bounded = truncateDeep(redacted);
  return bounded && typeof bounded === 'object' && !Array.isArray(bounded)
    ? (bounded as Record<string, unknown>)
    : {};
}

export function toAgentAuditLogDto(row: AgentAuditLog): AgentAuditLogDto {
  return {
    id: row.id,
    sessionId: row.sessionId ?? null,
    userId: row.userId,
    providerId: row.providerId,
    model: row.model,
    toolName: row.toolName,
    argsSummary: (row.argsSummary ?? {}) as Record<string, unknown>,
    resultStatus: row.resultStatus,
    requiresConfirmation: Boolean(row.requiresConfirmation),
    confirmedByUser: Boolean(row.confirmedByUser),
    tokensIn: row.tokensIn,
    tokensOut: row.tokensOut,
    latencyMs: row.latencyMs,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function recordAgentAuditLog(
  entry: RecordAgentAuditLogInput,
  db: AppDb = getDb(),
): Promise<AgentAuditLogDto> {
  const safeArgs = sanitizeArgsSummary(entry.argsSummary, entry.extraSecretsToRedact);
  const tokensIn = Math.max(0, Math.round(Number(entry.tokensIn) || 0));
  const tokensOut = Math.max(0, Math.round(Number(entry.tokensOut) || 0));
  const latencyMs = Math.max(0, Math.round(Number(entry.latencyMs) || 0));

  const [inserted] = await db
    .insert(agentAuditLogs)
    .values({
      sessionId: entry.sessionId ?? null,
      userId: entry.userId,
      providerId: entry.providerId.slice(0, 64),
      model: entry.model.slice(0, 128),
      toolName: entry.toolName.slice(0, 128),
      argsSummary: safeArgs,
      resultStatus: entry.resultStatus.slice(0, 128),
      requiresConfirmation: Boolean(entry.requiresConfirmation),
      confirmedByUser: Boolean(entry.confirmedByUser),
      tokensIn,
      tokensOut,
      latencyMs,
    })
    .returning();

  return toAgentAuditLogDto(inserted);
}

export async function listAgentAuditLogs(
  userId: string,
  opts: { db?: AppDb; sessionId?: string; limit?: number } = {},
): Promise<AgentAuditLogDto[]> {
  const db = opts.db ?? getDb();
  const limit = Math.min(200, Math.max(1, Math.round(opts.limit ?? 50)));
  const rows = await db
    .select()
    .from(agentAuditLogs)
    .where(
      and(
        eq(agentAuditLogs.userId, userId),
        ...(opts.sessionId ? [eq(agentAuditLogs.sessionId, opts.sessionId)] : []),
      ),
    )
    .orderBy(desc(agentAuditLogs.createdAt), desc(agentAuditLogs.id))
    .limit(limit);

  return rows.map(toAgentAuditLogDto);
}

export async function updateAgentAuditLogConfirmation(
  userId: string,
  auditLogId: string,
  patch: {
    confirmedByUser: boolean;
    resultStatus: string;
    argsSummaryPatch?: Record<string, unknown>;
  },
  db: AppDb = getDb(),
): Promise<AgentAuditLogDto | null> {
  const [existing] = await db
    .select()
    .from(agentAuditLogs)
    .where(and(eq(agentAuditLogs.id, auditLogId), eq(agentAuditLogs.userId, userId)))
    .limit(1);

  if (!existing) return null;

  const mergedArgs = patch.argsSummaryPatch
    ? sanitizeArgsSummary({
        ...((existing.argsSummary ?? {}) as Record<string, unknown>),
        ...patch.argsSummaryPatch,
      })
    : ((existing.argsSummary ?? {}) as Record<string, unknown>);

  const [updated] = await db
    .update(agentAuditLogs)
    .set({
      confirmedByUser: patch.confirmedByUser,
      resultStatus: patch.resultStatus.slice(0, 128),
      argsSummary: mergedArgs,
    })
    .where(and(eq(agentAuditLogs.id, auditLogId), eq(agentAuditLogs.userId, userId)))
    .returning();

  return updated ? toAgentAuditLogDto(updated) : null;
}

// ============================================================================
// Persisted Agent Sessions CRUD (Strict userId Ownership)
// ============================================================================

function normalizeSessionMessages(raw: unknown): AgentSessionMessage[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is AgentSessionMessage =>
      Boolean(item) && typeof item === 'object' && typeof (item as AgentSessionMessage).text === 'string',
  );
}

function toAgentSessionSummary(row: AgentSession): AgentSessionSummary {
  const messages = normalizeSessionMessages(row.messages);
  return {
    id: row.id,
    userId: row.userId,
    title: row.title,
    symbol: row.symbol,
    timeframe: row.timeframe,
    providerId: row.providerId,
    messageCount: messages.length,
    tokensUsed: row.tokensUsed,
    estimatedCostUsd: Math.round((Number(row.estimatedCostUsd) || 0) * 1_000_000) / 1_000_000,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toAgentSessionDetail(row: AgentSession): AgentSessionDetail {
  return {
    ...toAgentSessionSummary(row),
    messages: normalizeSessionMessages(row.messages),
  };
}

function deriveSessionTitle(explicitTitle: string | undefined, prompt: string | undefined, symbol: string): string {
  const cleanExplicit = explicitTitle?.trim();
  if (cleanExplicit) return cleanExplicit.slice(0, 120);
  const cleanPrompt = prompt?.replace(/\s+/g, ' ').trim();
  if (cleanPrompt) {
    return cleanPrompt.length > 64 ? `${cleanPrompt.slice(0, 61)}...` : cleanPrompt;
  }
  return `${symbol} Analysis Session`;
}

export interface UpsertAgentSessionInput {
  sessionId?: string;
  title?: string;
  symbol: string;
  timeframe: string;
  providerId: string;
  appendMessages?: AgentSessionMessage[];
  tokensDelta?: number;
  estimatedCostDeltaUsd?: number;
  promptForTitle?: string;
}

export async function listAgentSessions(
  userId: string,
  opts: { db?: AppDb; limit?: number } = {},
): Promise<AgentSessionSummary[]> {
  const db = opts.db ?? getDb();
  const limit = Math.min(100, Math.max(1, Math.round(opts.limit ?? 30)));
  const rows = await db
    .select()
    .from(agentSessions)
    .where(eq(agentSessions.userId, userId))
    .orderBy(desc(agentSessions.updatedAt), desc(agentSessions.id))
    .limit(limit);

  return rows.map(toAgentSessionSummary);
}

export async function getAgentSession(
  userId: string,
  sessionId: string,
  db: AppDb = getDb(),
): Promise<AgentSessionDetail | null> {
  const cleanId = sessionId.trim();
  if (!cleanId) return null;

  const [row] = await db
    .select()
    .from(agentSessions)
    .where(and(eq(agentSessions.id, cleanId), eq(agentSessions.userId, userId)))
    .limit(1);

  return row ? toAgentSessionDetail(row) : null;
}

export async function upsertAgentSession(
  userId: string,
  input: UpsertAgentSessionInput,
  db: AppDb = getDb(),
): Promise<AgentSessionDetail> {
  const now = new Date();
  const cleanSessionId = input.sessionId?.trim();
  const symbol = (input.symbol || 'BTCUSD').trim().toUpperCase().slice(0, 32);
  const timeframe = (input.timeframe || '15m').trim().slice(0, 16);
  const providerId = (input.providerId || 'gemini').trim().slice(0, 32);
  const tokensDelta = Math.max(0, Math.round(Number(input.tokensDelta) || 0));
  const costDelta =
    Number.isFinite(input.estimatedCostDeltaUsd) && (input.estimatedCostDeltaUsd ?? 0) > 0
      ? Number(input.estimatedCostDeltaUsd)
      : 0;
  const toAppend = Array.isArray(input.appendMessages) ? input.appendMessages : [];

  if (cleanSessionId) {
    const [existing] = await db
      .select()
      .from(agentSessions)
      .where(eq(agentSessions.id, cleanSessionId))
      .limit(1);

    if (existing) {
      if (existing.userId !== userId) {
        throw new AgentServiceError('Agent session not found.', 404, 'NOT_FOUND');
      }

      const prevMessages = normalizeSessionMessages(existing.messages);
      const nextMessages = [...prevMessages, ...toAppend].slice(-MAX_STORED_SESSION_MESSAGES);
      const nextTitle =
        input.title?.trim()
          ? input.title.trim().slice(0, 120)
          : existing.title === 'New Trading Session' && input.promptForTitle
            ? deriveSessionTitle(undefined, input.promptForTitle, symbol)
            : existing.title;

      const [updated] = await db
        .update(agentSessions)
        .set({
          title: nextTitle,
          symbol,
          timeframe,
          providerId,
          messages: nextMessages,
          tokensUsed: existing.tokensUsed + tokensDelta,
          estimatedCostUsd:
            Math.round(((Number(existing.estimatedCostUsd) || 0) + costDelta) * 1_000_000) /
            1_000_000,
          updatedAt: now,
        })
        .where(and(eq(agentSessions.id, existing.id), eq(agentSessions.userId, userId)))
        .returning();

      return toAgentSessionDetail(updated);
    }
  }

  const nextId =
    cleanSessionId && /^[a-zA-Z0-9_-]{8,128}$/.test(cleanSessionId)
      ? cleanSessionId
      : crypto.randomUUID();
  const title = deriveSessionTitle(input.title, input.promptForTitle, symbol);

  const [inserted] = await db
    .insert(agentSessions)
    .values({
      id: nextId,
      userId,
      title,
      symbol,
      timeframe,
      providerId,
      messages: toAppend.slice(-MAX_STORED_SESSION_MESSAGES),
      tokensUsed: tokensDelta,
      estimatedCostUsd: Math.round(costDelta * 1_000_000) / 1_000_000,
      createdAt: now,
      updatedAt: now,
    })
    .returning();

  return toAgentSessionDetail(inserted);
}

export async function deleteAgentSession(
  userId: string,
  sessionId: string,
  db: AppDb = getDb(),
): Promise<boolean> {
  const cleanId = sessionId.trim();
  if (!cleanId) return false;

  const deleted = await db
    .delete(agentSessions)
    .where(and(eq(agentSessions.id, cleanId), eq(agentSessions.userId, userId)))
    .returning({ id: agentSessions.id });

  return deleted.length > 0;
}

// ============================================================================
// Pending Confirmation Store (CacheBus 15m TTL + agentAuditLogs + Strict Ownership)
// ============================================================================

export interface StoredPendingActionRecord {
  userId: string;
  sessionId: string | null;
  auditLogId: string;
  providerId: string;
  model: string;
  toolName: string;
  action: PendingAgentAction;
}

export interface CreatePendingActionInput {
  userId: string;
  sessionId?: string | null;
  providerId: string;
  model: string;
  toolName: string;
  kind: PendingAgentActionKind;
  symbol: string;
  summary: string;
  riskNote?: string;
  payload: Record<string, unknown>;
}

export function pendingActionCacheKey(actionId: string): string {
  return `${PENDING_ACTION_CACHE_PREFIX}${actionId}`;
}

export async function createPendingAction(
  input: CreatePendingActionInput,
  opts: { db?: AppDb; cacheBus?: CacheBus; ttlSeconds?: number } = {},
): Promise<PendingAgentAction> {
  const db = opts.db ?? getDb();
  const cacheBus = opts.cacheBus ?? getCacheBus();
  const ttlSeconds = opts.ttlSeconds ?? PENDING_ACTION_TTL_SECONDS;
  const now = Date.now();
  const id = crypto.randomUUID();

  const action: PendingAgentAction = {
    id,
    kind: input.kind,
    symbol: input.symbol.trim().toUpperCase(),
    summary: input.summary.trim(),
    ...(input.riskNote ? { riskNote: input.riskNote.trim() } : {}),
    payload: sanitizeArgsSummary(input.payload),
    status: 'pending',
    createdAt: now,
    expiresAt: now + ttlSeconds * 1000,
  };

  const auditRow = await recordAgentAuditLog(
    {
      sessionId: input.sessionId ?? null,
      userId: input.userId,
      providerId: input.providerId,
      model: input.model,
      toolName: input.toolName,
      argsSummary: {
        pendingActionId: id,
        kind: action.kind,
        symbol: action.symbol,
        summary: action.summary,
        ...(action.riskNote ? { riskNote: action.riskNote } : {}),
        payload: action.payload,
      },
      resultStatus: 'pending_confirmation',
      requiresConfirmation: true,
      confirmedByUser: false,
      tokensIn: 0,
      tokensOut: 0,
      latencyMs: 0,
    },
    db,
  );

  const record: StoredPendingActionRecord = {
    userId: input.userId,
    sessionId: input.sessionId ?? null,
    auditLogId: auditRow.id,
    providerId: input.providerId,
    model: input.model,
    toolName: input.toolName,
    action,
  };

  await cacheBus.setJson(pendingActionCacheKey(id), record, ttlSeconds);
  return action;
}

export async function getPendingAction(
  userId: string,
  actionId: string,
  opts: { cacheBus?: CacheBus } = {},
): Promise<StoredPendingActionRecord | null> {
  const cleanId = actionId.trim();
  if (!cleanId) return null;

  const cacheBus = opts.cacheBus ?? getCacheBus();
  const record = await cacheBus.getJson<StoredPendingActionRecord>(pendingActionCacheKey(cleanId));
  if (!record) return null;

  // Strict tenant isolation: User B can never inspect or resolve User A's pending action
  if (record.userId !== userId) {
    return null;
  }

  if (record.action.status === 'pending' && Date.now() > record.action.expiresAt) {
    return {
      ...record,
      action: { ...record.action, status: 'expired' },
    };
  }

  return record;
}

export async function resolvePendingAction<TResult = unknown>(
  userId: string,
  actionId: string,
  decision: 'confirm' | 'reject',
  opts: {
    db?: AppDb;
    cacheBus?: CacheBus;
    executor?: (record: StoredPendingActionRecord) => Promise<TResult>;
  } = {},
): Promise<{ action: PendingAgentAction; executionResult?: TResult }> {
  const cleanId = actionId.trim();
  if (!cleanId) {
    throw new AgentServiceError('Action ID is required.', 400, 'BAD_REQUEST');
  }

  const db = opts.db ?? getDb();
  const cacheBus = opts.cacheBus ?? getCacheBus();
  const cacheKey = pendingActionCacheKey(cleanId);
  const record = await cacheBus.getJson<StoredPendingActionRecord>(cacheKey);

  // Strict ownership check: missing or owned by another user -> 404 (never reveal existence)
  if (!record || record.userId !== userId) {
    throw new AgentServiceError('Pending action not found.', 404, 'NOT_FOUND');
  }

  if (record.action.status !== 'pending') {
    throw new AgentServiceError(
      `Pending action is already ${record.action.status}.`,
      409,
      'ACTION_ALREADY_RESOLVED',
      { status: record.action.status },
    );
  }

  if (Date.now() > record.action.expiresAt) {
    const expiredAction: PendingAgentAction = { ...record.action, status: 'expired' };
    await cacheBus.setJson(
      cacheKey,
      { ...record, action: expiredAction },
      RESOLVED_ACTION_RETENTION_SECONDS,
    );
    await updateAgentAuditLogConfirmation(
      userId,
      record.auditLogId,
      { confirmedByUser: false, resultStatus: 'expired' },
      db,
    );
    throw new AgentServiceError(
      'Pending action has expired. Please re-run the agent request.',
      410,
      'ACTION_EXPIRED',
    );
  }

  const lockKey = `${PENDING_ACTION_LOCK_PREFIX}${cleanId}`;
  const lock = await cacheBus.incrWithTtl(lockKey, 30);
  if (lock.count > 1) {
    throw new AgentServiceError(
      'This pending action is already being processed.',
      409,
      'ACTION_IN_PROGRESS',
    );
  }

  try {
    if (decision === 'reject') {
      const rejectedAction: PendingAgentAction = { ...record.action, status: 'rejected' };
      await cacheBus.setJson(
        cacheKey,
        { ...record, action: rejectedAction },
        RESOLVED_ACTION_RETENTION_SECONDS,
      );
      await updateAgentAuditLogConfirmation(
        userId,
        record.auditLogId,
        {
          confirmedByUser: false,
          resultStatus: 'rejected_by_user',
          argsSummaryPatch: { resolution: 'rejected', resolvedAt: new Date().toISOString() },
        },
        db,
      );
      return { action: rejectedAction };
    }

    // decision === 'confirm'
    let executionResult: TResult | undefined;
    if (opts.executor) {
      try {
        executionResult = await opts.executor(record);
      } catch (err) {
        await updateAgentAuditLogConfirmation(
          userId,
          record.auditLogId,
          {
            confirmedByUser: false,
            resultStatus: 'execution_failed',
            argsSummaryPatch: {
              executionError: err instanceof Error ? err.message : String(err),
            },
          },
          db,
        );
        throw err;
      }
    }

    const confirmedAction: PendingAgentAction = { ...record.action, status: 'confirmed' };
    await cacheBus.setJson(
      cacheKey,
      { ...record, action: confirmedAction },
      RESOLVED_ACTION_RETENTION_SECONDS,
    );
    await updateAgentAuditLogConfirmation(
      userId,
      record.auditLogId,
      {
        confirmedByUser: true,
        resultStatus: 'confirmed',
        argsSummaryPatch: { resolution: 'confirmed', confirmedAt: new Date().toISOString() },
      },
      db,
    );

    return { action: confirmedAction, executionResult };
  } finally {
    await cacheBus.del(lockKey).catch(() => {});
  }
}
