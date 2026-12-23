import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import cookieParser from 'cookie-parser';
import express from 'express';
import { eq } from 'drizzle-orm';
import type {
  AgentAuditLogsResponse,
  AgentQuotaResponse,
  AgentSessionDetailResponse,
  AgentSessionsResponse,
  AgentStreamEvent,
  HardenedAgentRunResponse,
  PendingAgentAction,
} from '../../shared/agentTypes.js';
import { createCacheBus, type CacheBus } from '../cache/redisBus.js';
import { createDb, runMigrations, type DbHandle } from '../db/client.js';
import {
  agentAuditLogs,
  orders,
  tradingBots,
  users,
} from '../db/schema.js';
import { submitOrder } from '../execution/executionService.js';
import { SESSION_COOKIE_NAME } from '../middleware/auth.js';
import { aiRouter } from '../routes/ai.js';
import { registerUser } from './authService.js';
import { updateProviderConfigForUser } from './providerRegistry.js';
import {
  ProviderCallError,
  runAutonomousTradingAgent,
  type AgentProviderCaller,
} from './tradingAgent.js';

// ============================================================================
// Test Harness (Real In-Memory PGlite + MemoryCacheBus + Express HTTP Server)
// ============================================================================

interface TestEnv {
  dbHandle: DbHandle;
  cacheBus: CacheBus;
  app: express.Express;
  server: http.Server;
  baseUrl: string;
  setProviderCaller(caller: AgentProviderCaller | undefined): void;
  close(): Promise<void>;
}

async function createTestEnv(): Promise<TestEnv> {
  const dbHandle = createDb({ memory: true });
  await runMigrations(dbHandle);
  const cacheBus = createCacheBus({ mode: 'memory' });

  const app = express();
  app.locals.dbHandle = dbHandle;
  app.locals.db = dbHandle.db;
  app.locals.cacheBus = cacheBus;
  app.locals.dnsLookup = async () => [{ address: '93.184.216.34', family: 4 }];
  app.use(cookieParser());
  app.use(express.json());
  app.use('/api', aiRouter);
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const message = err instanceof Error ? err.message : String(err);
    if (!res.headersSent) {
      res.status(500).json({ ok: false, error: 'INTERNAL_ERROR', message });
    }
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;

  return {
    dbHandle,
    cacheBus,
    app,
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    setProviderCaller(caller) {
      app.locals.agentProviderCaller = caller;
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await cacheBus.close();
      await dbHandle.close();
    },
  };
}

async function createUser(db: DbHandle['db'], email: string, displayName: string) {
  const registered = await registerUser(
    { email, password: 'StrongPassword!123', displayName },
    db,
  );
  return { ...registered, token: registered.sessionToken };
}

async function apiJson<T = Record<string, unknown>>(
  baseUrl: string,
  path: string,
  opts: { method?: string; token?: string; body?: unknown } = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts.token) headers.Cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(opts.token)}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

function parseSseFrames(rawText: string): Array<{ event: string; data: AgentStreamEvent }> {
  const frames: Array<{ event: string; data: AgentStreamEvent }> = [];
  const blocks = rawText.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed || trimmed.startsWith(':')) continue;
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim());
      }
    }
    if (dataLines.length > 0) {
      frames.push({
        event: eventName,
        data: JSON.parse(dataLines.join('\n')) as AgentStreamEvent,
      });
    }
  }
  return frames;
}

async function postSseStream(
  baseUrl: string,
  path: string,
  opts: { token: string; body: unknown; signal?: AbortSignal },
): Promise<{
  status: number;
  headers: Headers;
  rawText: string;
  events: Array<{ event: string; data: AgentStreamEvent }>;
}> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(opts.token)}`,
    },
    body: JSON.stringify(opts.body),
    signal: opts.signal,
  });
  const rawText = await res.text();
  const isSse = (res.headers.get('content-type') || '').includes('text/event-stream');
  return {
    status: res.status,
    headers: res.headers,
    rawText,
    events: isSse ? parseSseFrames(rawText) : [],
  };
}

// ============================================================================
// 1. SSE Streaming: status, step, token, confirmation_required, quota, done + Sessions
// ============================================================================

test('POST /api/agent/stream emits status, step, confirmation_required, token, quota, done and persists session', async () => {
  const env = await createTestEnv();
  try {
    const userA = await createUser(env.dbHandle.db, 'alice@tvultra.test', 'Alice');
    const userB = await createUser(env.dbHandle.db, 'bob@tvultra.test', 'Bob');

    await updateProviderConfigForUser(
      userA.user.id,
      { provider: 'gemini', apiKey: 'AIzaTestSecretKeyAlice1234567890', setActive: true },
      { db: env.dbHandle.db },
    );

    let turnCounter = 0;
    env.setProviderCaller(async (req) => {
      turnCounter += 1;
      if (turnCounter === 1) {
        return {
          text: '',
          toolCalls: [
            { id: 'call-snap', name: 'get_account_snapshot', args: {} },
            {
              id: 'call-order',
              name: 'place_order',
              args: {
                symbol: 'AAPL',
                side: 'buy',
                orderType: 'market',
                qty: 5,
                referencePrice: 200,
                stopLoss: 192,
                takeProfit: 216,
                note: 'Breakout entry above resistance',
              },
            },
          ],
          modelUsed: req.model,
          tokensIn: 420,
          tokensOut: 110,
        };
      }
      req.onToken?.('Staged BUY 5 AAPL ');
      req.onToken?.('awaiting your explicit confirmation.');
      return {
        text: 'Staged BUY 5 AAPL awaiting your explicit confirmation.',
        toolCalls: [],
        modelUsed: req.model,
        tokensIn: 510,
        tokensOut: 60,
        streamedTokens: true,
      };
    });

    const streamRes = await postSseStream(env.baseUrl, '/api/agent/stream', {
      token: userA.token,
      body: {
        prompt: 'Check my account and prepare a buy order for 5 AAPL.',
        chartContext: {
          symbol: 'AAPL',
          timeframe: '15m',
          lastBar: { time: 1700000000, open: 199, high: 201, low: 198, close: 200, volume: 10000 },
        },
      },
    });

    assert.equal(streamRes.status, 200);
    assert.match(streamRes.headers.get('content-type') || '', /text\/event-stream/);
    assert.match(streamRes.headers.get('cache-control') || '', /no-cache/);
    assert.equal(streamRes.headers.get('x-accel-buffering'), 'no');

    const eventTypes = streamRes.events.map((e) => e.event);
    assert.ok(eventTypes.includes('status'), `Expected status event, got ${eventTypes.join(',')}`);
    assert.ok(eventTypes.includes('step'), `Expected step event, got ${eventTypes.join(',')}`);
    assert.ok(
      eventTypes.includes('confirmation_required'),
      `Expected confirmation_required event, got ${eventTypes.join(',')}`,
    );
    assert.ok(eventTypes.includes('token'), `Expected token event, got ${eventTypes.join(',')}`);
    assert.ok(eventTypes.includes('quota'), `Expected quota event, got ${eventTypes.join(',')}`);
    assert.ok(eventTypes.includes('done'), `Expected done event, got ${eventTypes.join(',')}`);

    const tokenText = streamRes.events
      .filter((e) => e.data.type === 'token')
      .map((e) => (e.data.type === 'token' ? e.data.delta : ''))
      .join('');
    assert.equal(tokenText, 'Staged BUY 5 AAPL awaiting your explicit confirmation.');

    const confirmEv = streamRes.events.find((e) => e.data.type === 'confirmation_required');
    assert.ok(confirmEv && confirmEv.data.type === 'confirmation_required');
    assert.equal(confirmEv.data.action.kind, 'order_submit');
    assert.equal(confirmEv.data.action.symbol, 'AAPL');
    assert.equal(confirmEv.data.action.status, 'pending');

    const doneEv = streamRes.events.find((e) => e.data.type === 'done');
    assert.ok(doneEv && doneEv.data.type === 'done');
    assert.equal(doneEv.data.provider, 'gemini');
    assert.equal(doneEv.data.steps.length, 2);
    assert.equal(doneEv.data.pendingActions.length, 1);
    assert.equal(doneEv.data.tokensIn, 930);
    assert.equal(doneEv.data.tokensOut, 170);
    assert.ok(doneEv.data.estimatedCostUsd > 0);
    assert.ok(doneEv.data.sessionId.length > 0);

    // Session persistence & strict userId isolation
    const listA = await apiJson<AgentSessionsResponse>(env.baseUrl, '/api/agent/sessions', {
      token: userA.token,
    });
    assert.equal(listA.status, 200);
    assert.equal(listA.data.sessions.length, 1);
    assert.equal(listA.data.sessions[0].id, doneEv.data.sessionId);
    assert.equal(listA.data.sessions[0].messageCount, 2);

    const detailA = await apiJson<AgentSessionDetailResponse>(
      env.baseUrl,
      `/api/agent/sessions/${doneEv.data.sessionId}`,
      { token: userA.token },
    );
    assert.equal(detailA.status, 200);
    assert.equal(detailA.data.session.messages.length, 2);

    // User B cannot view or delete User A's session
    const detailB = await apiJson(
      env.baseUrl,
      `/api/agent/sessions/${doneEv.data.sessionId}`,
      { token: userB.token },
    );
    assert.equal(detailB.status, 404);

    const deleteB = await apiJson(
      env.baseUrl,
      `/api/agent/sessions/${doneEv.data.sessionId}`,
      { method: 'DELETE', token: userB.token },
    );
    assert.equal(deleteB.status, 404);

    // User A can delete their own session
    const deleteA = await apiJson(
      env.baseUrl,
      `/api/agent/sessions/${doneEv.data.sessionId}`,
      { method: 'DELETE', token: userA.token },
    );
    assert.equal(deleteA.status, 200);
  } finally {
    await env.close();
  }
});

// ============================================================================
// 2. Mandatory Human-in-the-Loop Confirmation Gate + Strict Multi-Tenant Ownership
// ============================================================================

test('place_order, deploy_trading_bot, and cancel_order NEVER mutate DB until owner explicitly confirms', async () => {
  const env = await createTestEnv();
  try {
    const userA = await createUser(env.dbHandle.db, 'trader-a@tvultra.test', 'Trader A');
    const userB = await createUser(env.dbHandle.db, 'trader-b@tvultra.test', 'Trader B');

    await updateProviderConfigForUser(
      userA.user.id,
      { provider: 'openai', apiKey: 'sk-test-openai-secret-key-999999', setActive: true },
      { db: env.dbHandle.db },
    );

    // Phase A: AI proposes place_order + deploy_trading_bot in one mission
    let callIdx = 0;
    env.setProviderCaller(async (req) => {
      callIdx += 1;
      if (callIdx === 1) {
        return {
          text: '',
          toolCalls: [
            {
              id: 'tc-order',
              name: 'place_order',
              args: {
                symbol: 'AAPL',
                side: 'buy',
                orderType: 'market',
                qty: 4,
                referencePrice: 250,
                stopLoss: 240,
                takeProfit: 270,
              },
            },
            {
              id: 'tc-bot',
              name: 'deploy_trading_bot',
              args: {
                name: 'Momentum Guard Bot',
                symbol: 'BTCUSD',
                timeframe: '15m',
                description:
                  'Buy when EMA 9 crosses above EMA 21 and RSI 14 > 50, exit when EMA 9 crosses below EMA 21, stop loss 2%, take profit 5%',
              },
            },
          ],
          modelUsed: req.model,
          tokensIn: 200,
          tokensOut: 80,
        };
      }
      return {
        text: 'Both actions have been staged and require your explicit confirmation before execution.',
        toolCalls: [],
        modelUsed: req.model,
        tokensIn: 260,
        tokensOut: 40,
      };
    });

    const runRes = await apiJson<HardenedAgentRunResponse>(env.baseUrl, '/api/agent/run', {
      method: 'POST',
      token: userA.token,
      body: {
        prompt: 'Buy 4 AAPL and deploy an EMA bot on BTCUSD.',
        chartContext: { symbol: 'AAPL', timeframe: '15m' },
      },
    });

    assert.equal(runRes.status, 200);
    assert.equal(runRes.data.ok, true);
    assert.equal(runRes.data.pendingActions?.length, 2);

    const orderAction = runRes.data.pendingActions!.find((a) => a.kind === 'order_submit')!;
    const botAction = runRes.data.pendingActions!.find((a) => a.kind === 'bot_deploy')!;
    assert.ok(orderAction);
    assert.ok(botAction);

    // CRITICAL ASSERTION: ZERO orders and ZERO bots exist in PostgreSQL before confirmation!
    const ordersBefore = await env.dbHandle.db.select().from(orders);
    const botsBefore = await env.dbHandle.db.select().from(tradingBots);
    assert.equal(ordersBefore.length, 0, 'AI must NEVER insert orders before user confirmation');
    assert.equal(botsBefore.length, 0, 'AI must NEVER insert tradingBots before user confirmation');

    // Audit logs recorded with requiresConfirmation = true, confirmedByUser = false
    const auditsBefore = await apiJson<AgentAuditLogsResponse>(
      env.baseUrl,
      '/api/agent/audit-logs',
      { token: userA.token },
    );
    assert.equal(auditsBefore.status, 200);
    const orderAuditBefore = auditsBefore.data.logs.find(
      (l) => l.toolName === 'place_order' && l.argsSummary.pendingActionId === orderAction.id,
    );
    assert.ok(orderAuditBefore);
    assert.equal(orderAuditBefore.requiresConfirmation, true);
    assert.equal(orderAuditBefore.confirmedByUser, false);
    assert.equal(orderAuditBefore.resultStatus, 'pending_confirmation');

    // User B CANNOT see User A's audit logs
    const auditsB = await apiJson<AgentAuditLogsResponse>(env.baseUrl, '/api/agent/audit-logs', {
      token: userB.token,
    });
    assert.equal(auditsB.status, 200);
    assert.equal(auditsB.data.logs.length, 0);

    // CRITICAL ASSERTION: User B trying to confirm OR reject User A's actions gets 404/403!
    const userBConfirmOrder = await apiJson(
      env.baseUrl,
      `/api/agent/confirm/${orderAction.id}`,
      { method: 'POST', token: userB.token },
    );
    assert.ok(
      userBConfirmOrder.status === 403 || userBConfirmOrder.status === 404,
      `Expected 403/404 for User B confirming User A's order, got ${userBConfirmOrder.status}`,
    );

    const userBRejectBot = await apiJson(
      env.baseUrl,
      `/api/agent/reject/${botAction.id}`,
      { method: 'POST', token: userB.token },
    );
    assert.ok(
      userBRejectBot.status === 403 || userBRejectBot.status === 404,
      `Expected 403/404 for User B rejecting User A's bot, got ${userBRejectBot.status}`,
    );

    // Still ZERO mutations in DB after User B's unauthorized attempts
    assert.equal((await env.dbHandle.db.select().from(orders)).length, 0);
    assert.equal((await env.dbHandle.db.select().from(tradingBots)).length, 0);

    // User A confirms orderAction -> executes via executionService with confirmedByUser: true, actor: 'agent'
    const confirmOrderRes = await apiJson<{
      ok: boolean;
      action: PendingAgentAction;
      executionResult: {
        order: { id: string; status: string; symbol: string; qty: number };
        fills: Array<{ qty: number }>;
        childOrders: Array<{ id: string }>;
      };
    }>(env.baseUrl, `/api/agent/confirm/${orderAction.id}`, {
      method: 'POST',
      token: userA.token,
    });

    assert.equal(confirmOrderRes.status, 200);
    assert.equal(confirmOrderRes.data.ok, true);
    assert.equal(confirmOrderRes.data.action.status, 'confirmed');
    assert.equal(confirmOrderRes.data.executionResult.order.status, 'filled');
    assert.equal(confirmOrderRes.data.executionResult.order.symbol, 'AAPL');
    assert.equal(confirmOrderRes.data.executionResult.order.qty, 4);
    assert.equal(confirmOrderRes.data.executionResult.fills.length, 1);
    assert.equal(confirmOrderRes.data.executionResult.childOrders.length, 2); // SL + TP brackets

    // Verify PostgreSQL orders table now has the executed order + bracket legs
    const ordersAfter = await env.dbHandle.db
      .select()
      .from(orders)
      .where(eq(orders.userId, userA.user.id));
    assert.ok(ordersAfter.length >= 1);

    // Verify agentAuditLogs.confirmedByUser flipped to true!
    const [updatedOrderAudit] = await env.dbHandle.db
      .select()
      .from(agentAuditLogs)
      .where(eq(agentAuditLogs.id, orderAuditBefore.id));
    assert.equal(updatedOrderAudit.confirmedByUser, true);
    assert.equal(updatedOrderAudit.resultStatus, 'confirmed');

    // Re-confirming the same action returns 409 CONFLICT (idempotent protection)
    const doubleConfirm = await apiJson(
      env.baseUrl,
      `/api/agent/confirm/${orderAction.id}`,
      { method: 'POST', token: userA.token },
    );
    assert.equal(doubleConfirm.status, 409);

    // User A confirms botAction -> creates tradingBot in PostgreSQL
    const confirmBotRes = await apiJson<{
      ok: boolean;
      action: PendingAgentAction;
      executionResult: { id: string; name: string; status: string; symbol: string };
    }>(env.baseUrl, `/api/agent/confirm/${botAction.id}`, {
      method: 'POST',
      token: userA.token,
    });
    assert.equal(confirmBotRes.status, 200);
    assert.equal(confirmBotRes.data.action.status, 'confirmed');
    assert.equal(confirmBotRes.data.executionResult.name, 'Momentum Guard Bot');
    assert.equal(confirmBotRes.data.executionResult.status, 'running');

    const botsAfter = await env.dbHandle.db
      .select()
      .from(tradingBots)
      .where(eq(tradingBots.userId, userA.user.id));
    assert.equal(botsAfter.length, 1);

    // Phase B: Test reject flow + cancel_order confirmation gate
    const openLimit = await submitOrder(
      userA.user.id,
      {
        idempotencyKey: 'manual-limit-1',
        symbol: 'AAPL',
        side: 'buy',
        orderType: 'limit',
        qty: 2,
        limitPrice: 180,
        referencePrice: 250,
      },
      { db: env.dbHandle.db, cacheBus: env.cacheBus },
    );
    assert.equal(openLimit.order.status, 'open');

    callIdx = 0;
    env.setProviderCaller(async (req) => {
      callIdx += 1;
      if (callIdx === 1) {
        return {
          text: '',
          toolCalls: [
            {
              id: 'tc-cancel',
              name: 'cancel_order',
              args: { orderId: openLimit.order.id, reason: 'Replacing setup' },
            },
          ],
          modelUsed: req.model,
          tokensIn: 120,
          tokensOut: 40,
        };
      }
      return {
        text: 'Cancellation staged for confirmation.',
        toolCalls: [],
        modelUsed: req.model,
        tokensIn: 140,
        tokensOut: 20,
      };
    });

    const cancelStageRes = await apiJson<HardenedAgentRunResponse>(env.baseUrl, '/api/agent/run', {
      method: 'POST',
      token: userA.token,
      body: {
        prompt: `Cancel order ${openLimit.order.id}`,
        chartContext: { symbol: 'AAPL', timeframe: '15m' },
      },
    });
    assert.equal(cancelStageRes.status, 200);
    const cancelAction = cancelStageRes.data.pendingActions![0];
    assert.equal(cancelAction.kind, 'order_cancel');

    // Order is STILL open before confirmation
    const [stillOpen] = await env.dbHandle.db
      .select()
      .from(orders)
      .where(eq(orders.id, openLimit.order.id));
    assert.equal(stillOpen.status, 'open');

    // User A rejects cancellation -> order stays open!
    const rejectCancel = await apiJson<{ ok: boolean; action: PendingAgentAction }>(
      env.baseUrl,
      `/api/agent/reject/${cancelAction.id}`,
      { method: 'POST', token: userA.token },
    );
    assert.equal(rejectCancel.status, 200);
    assert.equal(rejectCancel.data.action.status, 'rejected');

    const [afterReject] = await env.dbHandle.db
      .select()
      .from(orders)
      .where(eq(orders.id, openLimit.order.id));
    assert.equal(afterReject.status, 'open');
  } finally {
    await env.close();
  }
});

// ============================================================================
// 3. Per-User Daily Token Quota Enforcement (HTTP 429 QUOTA_EXCEEDED)
// ============================================================================

test('Per-user daily token quota returns HTTP 429 QUOTA_EXCEEDED once exhausted without affecting other users', async () => {
  const env = await createTestEnv();
  try {
    const userA = await createUser(env.dbHandle.db, 'quota-a@tvultra.test', 'Quota A');
    const userB = await createUser(env.dbHandle.db, 'quota-b@tvultra.test', 'Quota B');

    await Promise.all([
      updateProviderConfigForUser(
        userA.user.id,
        { provider: 'gemini', apiKey: 'AIzaQuotaKeyUserA111111111', setActive: true },
        { db: env.dbHandle.db },
      ),
      updateProviderConfigForUser(
        userB.user.id,
        { provider: 'gemini', apiKey: 'AIzaQuotaKeyUserB222222222', setActive: true },
        { db: env.dbHandle.db },
      ),
    ]);

    // Set a tight 500-token daily cap for User A
    await env.dbHandle.db
      .update(users)
      .set({ dailyTokenQuota: 500 })
      .where(eq(users.id, userA.user.id));

    env.setProviderCaller(async (req) => ({
      text: 'Market looks constructive.',
      toolCalls: [],
      modelUsed: req.model,
      tokensIn: 350,
      tokensOut: 200, // total 550 > 500 quota
    }));

    // First run succeeds and consumes 550 tokens
    const firstRun = await apiJson<HardenedAgentRunResponse>(env.baseUrl, '/api/agent/run', {
      method: 'POST',
      token: userA.token,
      body: { prompt: 'Quick summary', chartContext: { symbol: 'BTCUSD', timeframe: '15m' } },
    });
    assert.equal(firstRun.status, 200);
    assert.equal(firstRun.data.ok, true);

    // Check GET /api/agent/quota
    const quotaRes = await apiJson<AgentQuotaResponse>(env.baseUrl, '/api/agent/quota', {
      token: userA.token,
    });
    assert.equal(quotaRes.status, 200);
    assert.equal(quotaRes.data.quota.dailyTokenQuota, 500);
    assert.equal(quotaRes.data.quota.tokensUsedToday, 550);
    assert.equal(quotaRes.data.quota.tokensRemaining, 0);
    assert.ok(quotaRes.data.quota.estimatedCostUsdToday > 0);

    // Subsequent POST /api/agent/run -> HTTP 429 QUOTA_EXCEEDED
    const blockedRun = await apiJson<{ ok: boolean; code: string; quota: { tokensRemaining: number } }>(
      env.baseUrl,
      '/api/agent/run',
      {
        method: 'POST',
        token: userA.token,
        body: { prompt: 'Second summary', chartContext: { symbol: 'BTCUSD', timeframe: '15m' } },
      },
    );
    assert.equal(blockedRun.status, 429);
    assert.equal(blockedRun.data.code, 'QUOTA_EXCEEDED');
    assert.equal(blockedRun.data.quota.tokensRemaining, 0);

    // Subsequent POST /api/agent/stream -> ALSO HTTP 429 QUOTA_EXCEEDED (before SSE starts)
    const blockedStream = await postSseStream(env.baseUrl, '/api/agent/stream', {
      token: userA.token,
      body: { prompt: 'Streamed summary', chartContext: { symbol: 'BTCUSD', timeframe: '15m' } },
    });
    assert.equal(blockedStream.status, 429);
    const parsedBlocked = JSON.parse(blockedStream.rawText) as { code: string };
    assert.equal(parsedBlocked.code, 'QUOTA_EXCEEDED');

    // User B is unaffected and succeeds cleanly
    const userBRun = await apiJson<HardenedAgentRunResponse>(env.baseUrl, '/api/agent/run', {
      method: 'POST',
      token: userB.token,
      body: { prompt: 'Summary for User B', chartContext: { symbol: 'BTCUSD', timeframe: '15m' } },
    });
    assert.equal(userBRun.status, 200);
    assert.equal(userBRun.data.ok, true);
  } finally {
    await env.close();
  }
});

// ============================================================================
// 4. Automatic Provider Failover (503/429 Primary -> Secondary Configured Provider)
// ============================================================================

test('Automatic provider failover switches from failing primary (503/429) to secondary configured provider with audit log & secret redaction', async () => {
  const env = await createTestEnv();
  try {
    const userA = await createUser(env.dbHandle.db, 'failover@tvultra.test', 'Failover Trader');
    const primarySecret = 'AIzaPrimarySuperSecretLeakTest987654';
    const secondarySecret = 'sk-ant-SecondarySecretTest123456';

    await updateProviderConfigForUser(
      userA.user.id,
      { provider: 'gemini', apiKey: primarySecret, setActive: true },
      { db: env.dbHandle.db },
    );
    await updateProviderConfigForUser(
      userA.user.id,
      { provider: 'claude', apiKey: secondarySecret },
      { db: env.dbHandle.db },
    );

    const attemptedProviders: string[] = [];
    env.setProviderCaller(async (req) => {
      attemptedProviders.push(req.provider);
      if (req.provider === 'gemini') {
        throw new ProviderCallError({
          provider: 'gemini',
          model: req.model,
          status: 503,
          code: 'UNREACHABLE',
          message: `Upstream 503 error for key ${primarySecret}`,
          retryable: true,
        });
      }
      if (req.provider === 'claude') {
        return {
          text: 'Recovered seamlessly via Claude secondary provider.',
          toolCalls: [],
          modelUsed: req.model,
          tokensIn: 180,
          tokensOut: 45,
        };
      }
      throw new Error(`Unexpected provider ${req.provider}`);
    });

    const streamRes = await postSseStream(env.baseUrl, '/api/agent/stream', {
      token: userA.token,
      body: {
        prompt: 'Analyze ETHUSDT trend.',
        provider: 'gemini',
        chartContext: { symbol: 'ETHUSDT', timeframe: '1h' },
      },
    });

    assert.equal(streamRes.status, 200);
    assert.deepEqual(attemptedProviders, ['gemini', 'claude']);

    const failoverEv = streamRes.events.find((e) => e.data.type === 'failover');
    assert.ok(failoverEv && failoverEv.data.type === 'failover');
    assert.equal(failoverEv.data.fromProvider, 'gemini');
    assert.equal(failoverEv.data.toProvider, 'claude');

    const doneEv = streamRes.events.find((e) => e.data.type === 'done');
    assert.ok(doneEv && doneEv.data.type === 'done');
    assert.equal(doneEv.data.provider, 'claude');
    assert.equal(doneEv.data.text, 'Recovered seamlessly via Claude secondary provider.');

    // Verify failover audit log exists AND secret was redacted!
    const logsRes = await apiJson<AgentAuditLogsResponse>(env.baseUrl, '/api/agent/audit-logs', {
      token: userA.token,
    });
    const failoverLog = logsRes.data.logs.find((l) => l.toolName === 'provider_failover');
    assert.ok(failoverLog, 'Expected provider_failover entry in agentAuditLogs');
    assert.equal(failoverLog.providerId, 'gemini');
    assert.equal(failoverLog.resultStatus, 'failover');
    const serializedLog = JSON.stringify(failoverLog);
    assert.ok(
      !serializedLog.includes(primarySecret),
      'Raw API key must NEVER appear in audit logs',
    );
    assert.ok(
      !streamRes.rawText.includes(primarySecret),
      'Raw API key must NEVER appear in SSE stream events',
    );

    // Also verify failover on HTTP 429 RATE_LIMITED from primary -> secondary
    attemptedProviders.length = 0;
    env.setProviderCaller(async (req) => {
      attemptedProviders.push(req.provider);
      if (req.provider === 'gemini') {
        throw new ProviderCallError({
          provider: 'gemini',
          model: req.model,
          status: 429,
          code: 'RATE_LIMITED',
          message: 'Upstream rate limit exceeded (429)',
          retryable: true,
        });
      }
      return {
        text: 'Handled via Claude after Gemini 429.',
        toolCalls: [],
        modelUsed: req.model,
        tokensIn: 90,
        tokensOut: 25,
      };
    });

    const rateLimitRes = await apiJson<HardenedAgentRunResponse>(env.baseUrl, '/api/agent/run', {
      method: 'POST',
      token: userA.token,
      body: {
        prompt: 'Analyze BTCUSDT after rate limit.',
        provider: 'gemini',
        chartContext: { symbol: 'BTCUSDT', timeframe: '1h' },
      },
    });
    assert.equal(rateLimitRes.status, 200);
    assert.equal(rateLimitRes.data.provider, 'claude');
    assert.deepEqual(attemptedProviders, ['gemini', 'claude']);
    assert.equal(rateLimitRes.data.failovers?.length, 1);
    assert.equal(rateLimitRes.data.failovers?.[0].fromProvider, 'gemini');
    assert.equal(rateLimitRes.data.failovers?.[0].toProvider, 'claude');

    // Also verify failover when explicitly requested provider is unconfigured (openai -> gemini/claude)
    attemptedProviders.length = 0;
    env.setProviderCaller(async (req) => {
      attemptedProviders.push(req.provider);
      return {
        text: `Handled by ${req.provider}`,
        toolCalls: [],
        modelUsed: req.model,
        tokensIn: 100,
        tokensOut: 20,
      };
    });

    const unconfRes = await postSseStream(env.baseUrl, '/api/agent/stream', {
      token: userA.token,
      body: {
        prompt: 'Fallback from unconfigured openai.',
        provider: 'openai',
        chartContext: { symbol: 'ETHUSDT', timeframe: '1h' },
      },
    });
    assert.equal(unconfRes.status, 200);
    const unconfFailover = unconfRes.events.find((e) => e.data.type === 'failover');
    assert.ok(unconfFailover && unconfFailover.data.type === 'failover');
    assert.equal(unconfFailover.data.fromProvider, 'openai');
    assert.equal(unconfFailover.data.toProvider, 'gemini');
    assert.deepEqual(attemptedProviders, ['gemini']);
  } finally {
    await env.close();
  }
});

// ============================================================================
// 5. Request Cancellation via AbortSignal (Direct & Live HTTP SSE Disconnect)
// ============================================================================

test('AbortSignal cleanly cancels upstream provider call without failing over, both directly and over HTTP SSE', async () => {
  const env = await createTestEnv();
  try {
    const userA = await createUser(env.dbHandle.db, 'abort@tvultra.test', 'Abort Tester');

    await updateProviderConfigForUser(
      userA.user.id,
      { provider: 'gemini', apiKey: 'AIzaAbortKeyPrimary111111', setActive: true },
      { db: env.dbHandle.db },
    );
    await updateProviderConfigForUser(
      userA.user.id,
      { provider: 'claude', apiKey: 'sk-ant-AbortKeySecondary222222' },
      { db: env.dbHandle.db },
    );

    // Part A: Direct runAutonomousTradingAgent AbortSignal cancellation
    const directAbort = new AbortController();
    const providersCalledDirect: string[] = [];
    let upstreamSignalAbortedDirect = false;

    const directPromise = runAutonomousTradingAgent(
      {
        prompt: 'Long running query',
        chartContext: { symbol: 'NVDA', timeframe: '5m' },
      },
      {
        userId: userA.user.id,
        db: env.dbHandle.db,
        cacheBus: env.cacheBus,
        signal: directAbort.signal,
        providerCaller: async (req) => {
          providersCalledDirect.push(req.provider);
          return new Promise((_resolve, reject) => {
            const onAbort = () => {
              upstreamSignalAbortedDirect = true;
              const err = new Error('Upstream aborted');
              err.name = 'AbortError';
              reject(err);
            };
            if (req.signal.aborted) {
              onAbort();
              return;
            }
            req.signal.addEventListener('abort', onAbort, { once: true });
          });
        },
      },
    );

    // Give the agent a tick to enter the provider call, then abort
    await new Promise((r) => setTimeout(r, 40));
    directAbort.abort();

    const directResult = await directPromise;
    assert.equal(upstreamSignalAbortedDirect, true);
    assert.equal(directResult.status, 499);
    assert.equal(directResult.body.ok, false);
    assert.equal(directResult.body.code, 'ABORTED');
    assert.deepEqual(
      providersCalledDirect,
      ['gemini'],
      'Client abort must NEVER fail over to secondary provider',
    );

    // Part B: Live HTTP POST /api/agent/stream client disconnect aborts server upstream signal
    let serverProviderEntered!: () => void;
    const providerEnteredPromise = new Promise<void>((r) => {
      serverProviderEntered = r;
    });
    let serverUpstreamAborted!: () => void;
    const upstreamAbortedPromise = new Promise<void>((r) => {
      serverUpstreamAborted = r;
    });

    env.setProviderCaller(async (req) => {
      serverProviderEntered();
      return new Promise((_resolve, reject) => {
        const onAbort = () => {
          serverUpstreamAborted();
          const err = new Error('Client disconnected');
          err.name = 'AbortError';
          reject(err);
        };
        if (req.signal.aborted) {
          onAbort();
          return;
        }
        req.signal.addEventListener('abort', onAbort, { once: true });
      });
    });

    const httpAbort = new AbortController();
    const fetchPromise = fetch(`${env.baseUrl}/api/agent/stream`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(userA.token)}`,
      },
      body: JSON.stringify({
        prompt: 'Stream that will be cancelled mid-flight',
        chartContext: { symbol: 'NVDA', timeframe: '5m' },
      }),
      signal: httpAbort.signal,
    }).catch((err: unknown) => err);

    // Wait for server handler to enter provider call, then abort client HTTP connection
    await Promise.race([
      providerEnteredPromise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Server handler did not enter provider call in time')), 3000),
      ),
    ]);
    httpAbort.abort();

    // Server upstream signal MUST abort promptly
    await Promise.race([
      upstreamAbortedPromise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Server upstream signal did not abort on client disconnect')), 2000),
      ),
    ]);
    await fetchPromise;
  } finally {
    await env.close();
  }
});
