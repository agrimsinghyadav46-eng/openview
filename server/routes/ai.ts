import { Router, type Response } from 'express';
import { z } from 'zod';
import type {
  AgentStreamEvent,
  HardenedAgentRunRequest,
} from '../../shared/agentTypes.js';
import type {
  OrderSide,
  OrderSubmitRequest,
  OrderType,
  TradingBotStatus,
} from '../../shared/executionTypes.js';
import type {
  AgentProviderUpdateRequest,
  GeminiInvokeRequest,
} from '../../shared/types.js';
import { getCacheBus, type CacheBus } from '../cache/redisBus.js';
import {
  ExecutionError,
  cancelOrder,
  createBot,
  submitOrder,
} from '../execution/executionService.js';
import {
  getRequestDb,
  requireAuth,
  type AuthenticatedRequest,
} from '../middleware/auth.js';
import { redactSecretsForLogs } from '../security/cryptoEnvelope.js';
import type { DnsLookupFn } from '../security/ssrf.js';
import {
  AgentQuotaExceededError,
  AgentServiceError,
  assertUserWithinQuota,
  deleteAgentSession,
  getAgentSession,
  getUserQuotaSummary,
  listAgentAuditLogs,
  listAgentSessions,
  resolvePendingAction,
  type StoredPendingActionRecord,
} from '../services/agentQuotaAndAudit.js';
import { getRawConnectionsConfigForUser } from '../services/connectionsStore.js';
import { invokeGemini, testGeminiConnection } from '../services/geminiClient.js';
import {
  clearProviderRuntimeKeyForUser,
  getActiveAgentProviderForUser,
  getMaskedProvidersStatusForUser,
  getProviderRuntimeConfigForUser,
  isProviderConfiguredForUser,
  isValidAgentProvider,
  runWithUserProviderContext,
  testProviderConnectionForUser,
  updateProviderConfigForUser,
} from '../services/providerRegistry.js';
import {
  AGENT_TOOL_COUNT,
  runAutonomousTradingAgent,
  type AgentProviderCaller,
} from '../services/tradingAgent.js';

const agentProviderEnum = z.enum(['gemini', 'claude', 'openai', 'groq', 'opencode']);

const providerUpdateSchema = z.object({
  provider: agentProviderEnum,
  apiKey: z.string().max(512).optional(),
  model: z.string().max(120).optional(),
  setActive: z.boolean().optional(),
  serverUrl: z.string().max(512).optional(),
  authMode: z.enum(['none', 'bearer', 'basic']).optional(),
  username: z.string().max(80).optional(),
});

const agentRunSchema = z
  .object({
    prompt: z.string().trim().min(1, 'Prompt cannot be empty.').max(24_000),
    provider: agentProviderEnum.optional(),
    model: z.string().max(120).optional(),
    sessionId: z.string().trim().min(1).max(128).optional(),
    title: z.string().trim().min(1).max(120).optional(),
    history: z.array(z.unknown()).max(100).optional(),
    chartContext: z
      .record(z.string(), z.unknown())
      .optional()
      .default({ symbol: 'BTCUSD', timeframe: '15m' }),
    watchlistSymbols: z.array(z.string().max(32)).max(100).optional(),
    loadedStrategy: z.unknown().optional(),
    activeBacktestReport: z.unknown().optional(),
    thinkingLevel: z
      .enum(['minimal', 'low', 'medium', 'high', 'LOW', 'MEDIUM', 'HIGH'])
      .optional(),
  })
  .passthrough();

const idParamSchema = z.string().trim().min(1).max(128);

const listLimitQuerySchema = z.object({
  limit: z
    .union([z.string(), z.number()])
    .optional()
    .transform((v) => (v === undefined || v === '' ? undefined : Number(v)))
    .refine((v) => v === undefined || (Number.isInteger(v) && v >= 1 && v <= 200), {
      message: 'limit must be an integer between 1 and 200.',
    }),
  sessionId: z.string().trim().min(1).max(128).optional(),
});

const geminiInvokeSchema = z
  .object({
    prompt: z.string().trim().min(1, 'Prompt is required.').max(24_000),
    chartContext: z.record(z.string(), z.unknown()),
    model: z.string().max(120).optional(),
    previousInteractionId: z.string().max(256).optional(),
    workflow: z.enum(['ta_brief', 'indicator_explainer', 'sql_copilot', 'custom']).optional(),
  })
  .passthrough();

function getRequestDnsLookup(req: AuthenticatedRequest): DnsLookupFn | undefined {
  return req.app?.locals?.dnsLookup as DnsLookupFn | undefined;
}

function getRequestCacheBus(req: AuthenticatedRequest): CacheBus {
  const bus = req.app?.locals?.cacheBus as CacheBus | undefined;
  return bus ?? getCacheBus();
}

function getRequestProviderCaller(req: AuthenticatedRequest): AgentProviderCaller | undefined {
  return req.app?.locals?.agentProviderCaller as AgentProviderCaller | undefined;
}

function linkClientAbort(req: AuthenticatedRequest, res: Response): {
  controller: AbortController;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const onDisconnect = () => {
    if (!res.writableEnded && !controller.signal.aborted) {
      controller.abort(new Error('Client disconnected'));
    }
  };
  const onReqClose = () => {
    if (!req.complete) {
      onDisconnect();
    }
  };

  req.on('aborted', onDisconnect);
  req.on('close', onReqClose);
  res.on('close', onDisconnect);

  return {
    controller,
    cleanup: () => {
      req.off('aborted', onDisconnect);
      req.off('close', onReqClose);
      res.off('close', onDisconnect);
    },
  };
}

function sendAgentError(res: Response, err: unknown): boolean {
  if (err instanceof AgentQuotaExceededError) {
    res.status(429).json({
      ok: false,
      code: err.code,
      error: err.code,
      message: err.message,
      quota: err.quota,
    });
    return true;
  }
  if (err instanceof AgentServiceError) {
    res.status(err.statusCode).json({
      ok: false,
      code: err.code,
      error: err.code,
      message: err.message,
      ...(err.details ? { details: err.details } : {}),
    });
    return true;
  }
  if (err instanceof ExecutionError) {
    res.status(err.statusCode).json({
      ok: false,
      code: err.code,
      error: err.code,
      message: err.message,
      ...(err.details ? { details: err.details } : {}),
    });
    return true;
  }
  return false;
}

async function executeConfirmedAction(
  userId: string,
  record: StoredPendingActionRecord,
  req: AuthenticatedRequest,
): Promise<unknown> {
  const db = getRequestDb(req);
  const cacheBus = getRequestCacheBus(req);
  const dnsLookup = getRequestDnsLookup(req);
  const { action } = record;
  const payload = action.payload ?? {};

  if (action.kind === 'order_submit') {
    const modifyOrderId =
      typeof payload.modifyOrderId === 'string' && payload.modifyOrderId.trim()
        ? payload.modifyOrderId.trim()
        : undefined;

    if (modifyOrderId) {
      await cancelOrder(userId, modifyOrderId, {
        db,
        cacheBus,
        actor: 'agent',
        dnsLookup,
      });
    }

    const sideRaw = String(payload.side || 'buy').toLowerCase();
    const side: OrderSide = sideRaw === 'sell' || sideRaw === 'short' ? 'sell' : 'buy';
    const typeRaw = String(payload.orderType || 'market').toLowerCase();
    const orderType: OrderType =
      typeRaw === 'limit' || typeRaw === 'stop' || typeRaw === 'stop_limit'
        ? typeRaw
        : 'market';

    const orderReq: OrderSubmitRequest = {
      ...(typeof payload.accountId === 'string' && payload.accountId.trim()
        ? { accountId: payload.accountId.trim() }
        : {}),
      idempotencyKey: `agent:confirm:${action.id}`,
      symbol: String(payload.symbol || action.symbol),
      side,
      orderType,
      qty: Number(payload.qty),
      ...(typeof payload.limitPrice === 'number' ? { limitPrice: payload.limitPrice } : {}),
      ...(typeof payload.stopPrice === 'number' ? { stopPrice: payload.stopPrice } : {}),
      ...(typeof payload.stopLoss === 'number' ? { stopLoss: payload.stopLoss } : {}),
      ...(typeof payload.takeProfit === 'number' ? { takeProfit: payload.takeProfit } : {}),
      ...(typeof payload.referencePrice === 'number'
        ? { referencePrice: payload.referencePrice }
        : {}),
      confirmedByUser: true,
      actor: 'agent',
    };

    return submitOrder(userId, orderReq, {
      db,
      cacheBus,
      actor: 'agent',
      dnsLookup,
    });
  }

  if (action.kind === 'order_cancel') {
    const orderId = typeof payload.orderId === 'string' ? payload.orderId.trim() : '';
    if (!orderId) {
      throw new AgentServiceError('Pending cancel action is missing orderId.', 400, 'BAD_REQUEST');
    }
    return cancelOrder(userId, orderId, {
      db,
      cacheBus,
      actor: 'agent',
      dnsLookup,
    });
  }

  if (action.kind === 'bot_deploy') {
    const statusRaw = String(payload.status || 'running');
    const status: TradingBotStatus =
      statusRaw === 'paused' || statusRaw === 'stopped' ? statusRaw : 'running';

    return createBot(
      userId,
      {
        ...(typeof payload.accountId === 'string' && payload.accountId.trim()
          ? { accountId: payload.accountId.trim() }
          : {}),
        ...(typeof payload.strategyId === 'string' && payload.strategyId.trim()
          ? { strategyId: payload.strategyId.trim() }
          : {}),
        name:
          typeof payload.name === 'string' && payload.name.trim()
            ? payload.name.trim()
            : `Agent Bot · ${action.symbol}`,
        symbol: String(payload.symbol || action.symbol),
        timeframe:
          typeof payload.timeframe === 'string' && payload.timeframe.trim()
            ? payload.timeframe.trim()
            : '15m',
        status,
        config:
          payload.config && typeof payload.config === 'object'
            ? (payload.config as Record<string, unknown>)
            : {},
      },
      { db },
    );
  }

  throw new AgentServiceError(`Unsupported pending action kind: ${String(action.kind)}`, 400, 'BAD_REQUEST');
}

export const aiRouter = Router();

// ============================================================================
// Provider Status & Management Routes
// ============================================================================

aiRouter.get('/agent/status', requireAuth, async (req: AuthenticatedRequest, res, next) => {
  try {
    const userId = req.auth!.user.id;
    const db = getRequestDb(req);
    const active = await getActiveAgentProviderForUser(userId, db);
    const activeCfg = await getProviderRuntimeConfigForUser(userId, active, db);
    const configured = await isProviderConfiguredForUser(userId, active, db);
    res.json({
      ok: true,
      configured,
      activeProvider: active,
      model: activeCfg.model,
      toolCount: AGENT_TOOL_COUNT,
    });
  } catch (err) {
    next(err);
  }
});

aiRouter.get('/providers', requireAuth, async (req: AuthenticatedRequest, res, next) => {
  try {
    const status = await getMaskedProvidersStatusForUser(req.auth!.user.id, getRequestDb(req));
    res.json(status);
  } catch (err) {
    next(err);
  }
});

aiRouter.post('/providers', requireAuth, async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = providerUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        code: 'BAD_REQUEST',
        message:
          parsed.error.issues[0]?.message ||
          'Valid provider (gemini, claude, openai, groq, opencode) is required.',
      });
      return;
    }

    const result = await updateProviderConfigForUser(
      req.auth!.user.id,
      parsed.data as AgentProviderUpdateRequest,
      {
        db: getRequestDb(req),
        dnsLookup: getRequestDnsLookup(req),
      },
    );
    if (!result.ok) {
      res.status(400).json({
        ok: false,
        code: 'BAD_REQUEST',
        message: result.error,
      });
      return;
    }
    res.json(result.status);
  } catch (err) {
    next(err);
  }
});

aiRouter.delete('/providers/:provider/key', requireAuth, async (req: AuthenticatedRequest, res, next) => {
  try {
    const provider = req.params.provider;
    if (!isValidAgentProvider(provider)) {
      res.status(400).json({
        ok: false,
        code: 'BAD_REQUEST',
        message: 'Unsupported provider.',
      });
      return;
    }
    const status = await clearProviderRuntimeKeyForUser(
      req.auth!.user.id,
      provider,
      getRequestDb(req),
    );
    res.json(status);
  } catch (err) {
    next(err);
  }
});

aiRouter.post('/providers/:provider/test', requireAuth, async (req: AuthenticatedRequest, res, next) => {
  try {
    const provider = req.params.provider;
    if (!isValidAgentProvider(provider)) {
      res.status(400).json({
        ok: false,
        code: 'BAD_REQUEST',
        message: 'Unsupported provider.',
      });
      return;
    }
    const result = await testProviderConnectionForUser(req.auth!.user.id, provider, {
      db: getRequestDb(req),
      dnsLookup: getRequestDnsLookup(req),
    });
    res.status(result.status).json(result.body);
  } catch (err) {
    next(err);
  }
});

// ============================================================================
// Hardened AI Agent Streaming, Execution, Confirmation, Quota, Sessions & Audit
// ============================================================================

aiRouter.post('/agent/stream', requireAuth, async (req: AuthenticatedRequest, res, next) => {
  const parsed = agentRunSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      ok: false,
      code: 'BAD_REQUEST',
      error: 'BAD_REQUEST',
      message: parsed.error.issues[0]?.message || 'Invalid agent stream request.',
    });
    return;
  }

  const userId = req.auth!.user.id;
  const db = getRequestDb(req);
  const cacheBus = getRequestCacheBus(req);
  const dnsLookup = getRequestDnsLookup(req);
  const providerCaller = getRequestProviderCaller(req);

  // Enforce daily token quota BEFORE establishing the 200 SSE stream so clients get HTTP 429
  try {
    await assertUserWithinQuota(userId, db);
  } catch (err) {
    if (sendAgentError(res, err)) return;
    next(err);
    return;
  }

  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const { controller, cleanup } = linkClientAbort(req, res);

  const writeSseEvent = (ev: AgentStreamEvent) => {
    if (res.writableEnded || res.destroyed) return;
    res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
  };

  try {
    await runWithUserProviderContext(
      userId,
      () =>
        runAutonomousTradingAgent(parsed.data as unknown as HardenedAgentRunRequest, {
          userId,
          db,
          cacheBus,
          signal: controller.signal,
          dnsLookup,
          providerCaller,
          skipQuotaCheck: true,
          onEvent: writeSseEvent,
        }),
      db,
    );
  } catch (err) {
    if (!res.writableEnded && !res.destroyed) {
      const msg = redactSecretsForLogs(
        err instanceof Error ? err.message : 'Agent stream failed unexpectedly.',
      );
      writeSseEvent({ type: 'error', code: 'INTERNAL_ERROR', message: msg });
    }
  } finally {
    cleanup();
    if (!res.writableEnded) {
      res.end();
    }
  }
});

aiRouter.post('/agent/run', requireAuth, async (req: AuthenticatedRequest, res, next) => {
  const parsed = agentRunSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      ok: false,
      code: 'BAD_REQUEST',
      error: 'BAD_REQUEST',
      message: parsed.error.issues[0]?.message || 'Invalid agent run request.',
    });
    return;
  }

  const userId = req.auth!.user.id;
  const db = getRequestDb(req);
  const cacheBus = getRequestCacheBus(req);
  const dnsLookup = getRequestDnsLookup(req);
  const providerCaller = getRequestProviderCaller(req);
  const { controller, cleanup } = linkClientAbort(req, res);

  try {
    await assertUserWithinQuota(userId, db);

    const result = await runWithUserProviderContext(
      userId,
      () =>
        runAutonomousTradingAgent(parsed.data as unknown as HardenedAgentRunRequest, {
          userId,
          db,
          cacheBus,
          signal: controller.signal,
          dnsLookup,
          providerCaller,
          skipQuotaCheck: true,
        }),
      db,
    );

    if (!res.writableEnded) {
      res.status(result.status).json(result.body);
    }
  } catch (err) {
    if (!res.writableEnded && sendAgentError(res, err)) return;
    if (!res.writableEnded) next(err);
  } finally {
    cleanup();
  }
});

aiRouter.post('/agent/confirm/:id', requireAuth, async (req: AuthenticatedRequest, res, next) => {
  const idParsed = idParamSchema.safeParse(req.params.id);
  if (!idParsed.success) {
    res.status(400).json({
      ok: false,
      code: 'BAD_REQUEST',
      error: 'BAD_REQUEST',
      message: 'Valid pending action ID is required.',
    });
    return;
  }

  const userId = req.auth!.user.id;
  const db = getRequestDb(req);
  const cacheBus = getRequestCacheBus(req);

  try {
    const resolved = await resolvePendingAction(userId, idParsed.data, 'confirm', {
      db,
      cacheBus,
      executor: (record) => executeConfirmedAction(userId, record, req),
    });

    res.status(200).json({
      ok: true,
      action: resolved.action,
      executionResult: resolved.executionResult,
    });
  } catch (err) {
    if (sendAgentError(res, err)) return;
    next(err);
  }
});

aiRouter.post('/agent/reject/:id', requireAuth, async (req: AuthenticatedRequest, res, next) => {
  const idParsed = idParamSchema.safeParse(req.params.id);
  if (!idParsed.success) {
    res.status(400).json({
      ok: false,
      code: 'BAD_REQUEST',
      error: 'BAD_REQUEST',
      message: 'Valid pending action ID is required.',
    });
    return;
  }

  const userId = req.auth!.user.id;
  const db = getRequestDb(req);
  const cacheBus = getRequestCacheBus(req);

  try {
    const resolved = await resolvePendingAction(userId, idParsed.data, 'reject', {
      db,
      cacheBus,
    });

    res.status(200).json({
      ok: true,
      action: resolved.action,
    });
  } catch (err) {
    if (sendAgentError(res, err)) return;
    next(err);
  }
});

aiRouter.get('/agent/quota', requireAuth, async (req: AuthenticatedRequest, res, next) => {
  try {
    const quota = await getUserQuotaSummary(req.auth!.user.id, getRequestDb(req));
    res.status(200).json({ ok: true, quota });
  } catch (err) {
    next(err);
  }
});

aiRouter.get('/agent/sessions', requireAuth, async (req: AuthenticatedRequest, res, next) => {
  try {
    const queryParsed = listLimitQuerySchema.safeParse(req.query);
    if (!queryParsed.success) {
      res.status(400).json({
        ok: false,
        code: 'BAD_REQUEST',
        error: 'BAD_REQUEST',
        message: queryParsed.error.issues[0]?.message || 'Invalid query parameters.',
      });
      return;
    }

    const sessions = await listAgentSessions(req.auth!.user.id, {
      db: getRequestDb(req),
      limit: queryParsed.data.limit,
    });
    res.status(200).json({ ok: true, sessions });
  } catch (err) {
    next(err);
  }
});

aiRouter.get('/agent/sessions/:id', requireAuth, async (req: AuthenticatedRequest, res, next) => {
  try {
    const idParsed = idParamSchema.safeParse(req.params.id);
    if (!idParsed.success) {
      res.status(400).json({
        ok: false,
        code: 'BAD_REQUEST',
        error: 'BAD_REQUEST',
        message: 'Valid session ID is required.',
      });
      return;
    }

    const session = await getAgentSession(req.auth!.user.id, idParsed.data, getRequestDb(req));
    if (!session) {
      res.status(404).json({
        ok: false,
        code: 'NOT_FOUND',
        error: 'NOT_FOUND',
        message: 'Agent session not found.',
      });
      return;
    }

    res.status(200).json({ ok: true, session });
  } catch (err) {
    next(err);
  }
});

aiRouter.delete('/agent/sessions/:id', requireAuth, async (req: AuthenticatedRequest, res, next) => {
  try {
    const idParsed = idParamSchema.safeParse(req.params.id);
    if (!idParsed.success) {
      res.status(400).json({
        ok: false,
        code: 'BAD_REQUEST',
        error: 'BAD_REQUEST',
        message: 'Valid session ID is required.',
      });
      return;
    }

    const deleted = await deleteAgentSession(req.auth!.user.id, idParsed.data, getRequestDb(req));
    if (!deleted) {
      res.status(404).json({
        ok: false,
        code: 'NOT_FOUND',
        error: 'NOT_FOUND',
        message: 'Agent session not found.',
      });
      return;
    }

    res.status(200).json({ ok: true, deleted: true, id: idParsed.data });
  } catch (err) {
    next(err);
  }
});

aiRouter.get('/agent/audit-logs', requireAuth, async (req: AuthenticatedRequest, res, next) => {
  try {
    const queryParsed = listLimitQuerySchema.safeParse(req.query);
    if (!queryParsed.success) {
      res.status(400).json({
        ok: false,
        code: 'BAD_REQUEST',
        error: 'BAD_REQUEST',
        message: queryParsed.error.issues[0]?.message || 'Invalid query parameters.',
      });
      return;
    }

    const logs = await listAgentAuditLogs(req.auth!.user.id, {
      db: getRequestDb(req),
      sessionId: queryParsed.data.sessionId,
      limit: queryParsed.data.limit,
    });
    res.status(200).json({ ok: true, logs });
  } catch (err) {
    next(err);
  }
});

// ============================================================================
// Direct Gemini Test & Invoke Routes
// ============================================================================

aiRouter.post('/gemini/test', requireAuth, async (req: AuthenticatedRequest, res, next) => {
  try {
    const cfg = await getProviderRuntimeConfigForUser(
      req.auth!.user.id,
      'gemini',
      getRequestDb(req),
    );
    const result = await testGeminiConnection(
      cfg.apiKey
        ? {
            enabled: true,
            authMode: 'apiKey',
            apiKey: cfg.apiKey,
            model: cfg.model as 'gemini-4-hydrogen',
          }
        : undefined,
    );
    res.status(result.status).json(result.body);
  } catch (err) {
    next(err);
  }
});

aiRouter.post('/gemini/invoke', requireAuth, async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = geminiInvokeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        code: 'BAD_REQUEST',
        message: parsed.error.issues[0]?.message || 'Request body is required.',
      });
      return;
    }

    const userId = req.auth!.user.id;
    const db = getRequestDb(req);
    const { gemini } = await getRawConnectionsConfigForUser(userId, db);
    const runtimeGemini = await getProviderRuntimeConfigForUser(userId, 'gemini', db);
    const result = await invokeGemini(
      runtimeGemini.apiKey ? { ...gemini, apiKey: runtimeGemini.apiKey } : gemini,
      parsed.data as unknown as GeminiInvokeRequest,
    );
    res.status(result.status).json(result.body);
  } catch (err) {
    next(err);
  }
});
