import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import type {
  AgentAuditLogsResponse,
  AgentQuotaResponse,
  AgentSessionDetailResponse,
  AgentSessionsResponse,
  AgentStreamEvent,
  PendingAgentAction,
} from '../../shared/agentTypes.js';
import type {
  ExecutionAccountSnapshot,
  LedgerEntryDto,
  OrderAuditLogDto,
  OrderDto,
} from '../../shared/executionTypes.js';
import type {
  CanonicalBar,
  CanonicalInstrumentSpec,
  CanonicalTick,
  FeedProviderId,
  ProviderFeedHealth,
} from '../../shared/marketDataTypes.js';
import type {
  MarketHeatmapResponse,
  MarketOhlcvResponse,
  MarketStatusResponse,
  OHLCVBar,
  StrategyRuleSpec,
} from '../../shared/types.js';
import { createApp } from '../../server/app.js';
import { createCacheBus, type CacheBus } from '../../server/cache/redisBus.js';
import { createDb, runMigrations, type DbHandle } from '../../server/db/client.js';
import {
  agentAuditLogs,
  backtestRuns,
  orders as ordersTable,
  providerConfigs,
} from '../../server/db/schema.js';
import {
  type ConnectorHistoricalRequest,
  type MarketConnector,
  type ProviderCredentials,
} from '../../server/market/connectors/types.js';
import { MarketFeedHub } from '../../server/market/feedHub.js';
import { upsertOhlcvBars } from '../../server/market/ohlcvStore.js';
import { SESSION_COOKIE_NAME } from '../../server/middleware/auth.js';
import { isEncryptedEnvelope } from '../../server/security/cryptoEnvelope.js';
import type { DnsLookupFn } from '../../server/security/ssrf.js';
import { clearMarketCache } from '../../server/services/marketData.js';
import { closeAllMarketStreams } from '../../server/services/marketStream.js';
import type { AgentProviderCaller } from '../../server/services/tradingAgent.js';

// Ensure deterministic AES-256-GCM master encryption key for isolated test runs
if (!process.env.MASTER_ENCRYPTION_KEY) {
  process.env.MASTER_ENCRYPTION_KEY =
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
}

const deterministicDnsLookup: DnsLookupFn = async (hostname) => {
  if (hostname === 'rebind.internal.test') {
    return [{ address: '10.0.0.9', family: 4 }];
  }
  return [{ address: '93.184.216.34', family: 4 }];
};

function buildDeterministicDailyBars(
  count: number,
  basePrice: number,
): CanonicalBar[] {
  const nowSec = Math.floor(Date.now() / 1000);
  const alignedEnd = nowSec - (nowSec % 86_400);
  const bars: CanonicalBar[] = [];
  let price = basePrice;

  for (let i = 0; i < count; i++) {
    const time = alignedEnd - (count - 1 - i) * 86_400;
    const wave = Math.sin(i * 0.35) * 0.018 + (i % 7 === 0 ? 0.012 : -0.004);
    const open = Number(price.toFixed(2));
    const close = Number(Math.max(1, open * (1 + wave)).toFixed(2));
    const high = Number((Math.max(open, close) * 1.015).toFixed(2));
    const low = Number((Math.min(open, close) * 0.985).toFixed(2));
    const volume = Math.round(12_000 + (i % 9) * 1_850);
    bars.push({
      time,
      open,
      high,
      low,
      close,
      volume,
    });
    price = close;
  }

  return bars;
}

class E2EMockConnector implements MarketConnector {
  readonly provider: FeedProviderId;
  readonly assetClasses: ReadonlyArray<CanonicalInstrumentSpec['assetClass']>;
  private readonly configured: boolean;
  private readonly barsBySymbol: Map<string, CanonicalBar[]>;
  private readonly ticksBySymbol: Map<string, CanonicalTick>;

  constructor(opts: {
    provider: FeedProviderId;
    assetClasses: Array<CanonicalInstrumentSpec['assetClass']>;
    configured: boolean;
    barsBySymbol?: Record<string, CanonicalBar[]>;
    ticksBySymbol?: Record<string, CanonicalTick>;
  }) {
    this.provider = opts.provider;
    this.assetClasses = opts.assetClasses;
    this.configured = opts.configured;
    this.barsBySymbol = new Map(
      Object.entries(opts.barsBySymbol ?? {}).map(([k, v]) => [k.toUpperCase(), v]),
    );
    this.ticksBySymbol = new Map(
      Object.entries(opts.ticksBySymbol ?? {}).map(([k, v]) => [k.toUpperCase(), v]),
    );
  }

  isConfigured(overrideCredentials?: ProviderCredentials): boolean {
    return this.configured || Boolean(overrideCredentials?.apiKey);
  }

  supportsSymbol(symbol: string): boolean {
    if (!this.configured) return false;
    const sym = symbol.toUpperCase();
    return this.barsBySymbol.has(sym) || this.ticksBySymbol.has(sym);
  }

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  subscribe(): void {}
  unsubscribe(): void {}

  getHealth(): ProviderFeedHealth {
    return {
      provider: this.provider,
      assetClasses: [...this.assetClasses],
      configured: this.configured,
      connected: this.configured,
      status: this.configured ? 'live' : 'unavailable',
      circuitState: 'closed',
      lastTickAt: this.configured ? Date.now() : null,
      lastError: this.configured ? null : 'API credentials not configured',
      reconnectAttempts: 0,
      subscribedSymbols: this.configured ? this.ticksBySymbol.size : 0,
    };
  }

  async fetchHistoricalBars(req: ConnectorHistoricalRequest): Promise<CanonicalBar[]> {
    if (!this.configured) return [];
    const list = this.barsBySymbol.get(req.symbol.toUpperCase()) ?? [];
    return list.slice(-(req.limit ?? 300));
  }

  async fetchQuote(symbol: string): Promise<CanonicalTick | null> {
    if (!this.configured) return null;
    return this.ticksBySymbol.get(symbol.toUpperCase()) ?? null;
  }

  async fetchQuotes(symbols: readonly string[]): Promise<CanonicalTick[]> {
    if (!this.configured) return [];
    const out: CanonicalTick[] = [];
    for (const sym of symbols) {
      const tick = this.ticksBySymbol.get(sym.toUpperCase());
      if (tick) out.push(tick);
    }
    return out;
  }
}

interface E2EHarness {
  baseUrl: string;
  dbHandle: DbHandle;
  cacheBus: CacheBus;
  hub: MarketFeedHub;
  server: http.Server;
  btcBars: CanonicalBar[];
  setAgentCaller: (caller: AgentProviderCaller) => void;
  close: () => Promise<void>;
}

async function createE2EHarness(): Promise<E2EHarness> {
  clearMarketCache();

  const dbHandle = createDb({ memory: true });
  await runMigrations(dbHandle);
  const cacheBus = createCacheBus({ mode: 'memory', sweepIntervalMs: 0 });

  const btcBars = buildDeterministicDailyBars(90, 62_000);
  const ethBars = buildDeterministicDailyBars(90, 3_200);
  const lastBtc = btcBars[btcBars.length - 1]!;
  const prevBtc = btcBars[btcBars.length - 2]!;
  const lastEth = ethBars[ethBars.length - 1]!;
  const prevEth = ethBars[ethBars.length - 2]!;

  // Persist 90d daily bars into Postgres so rolling 30d realized volatility baseline computes
  await upsertOhlcvBars('BTCUSDT', '1D', btcBars, 'binance', dbHandle.db);
  await upsertOhlcvBars('ETHUSDT', '1D', ethBars, 'binance', dbHandle.db);

  const now = Date.now();
  const btcTick: CanonicalTick = {
    symbol: 'BTCUSDT',
    price: lastBtc.close,
    bid: Number((lastBtc.close - 1.5).toFixed(2)),
    ask: Number((lastBtc.close + 1.5).toFixed(2)),
    open: lastBtc.open,
    high: lastBtc.high,
    low: lastBtc.low,
    prevClose: prevBtc.close,
    change: Number((lastBtc.close - prevBtc.close).toFixed(2)),
    changePercent: Number((((lastBtc.close - prevBtc.close) / prevBtc.close) * 100).toFixed(2)),
    volume: lastBtc.volume,
    timestamp: now,
    receivedAt: now,
    provider: 'binance',
    feedStatus: 'live',
  };

  const ethTick: CanonicalTick = {
    symbol: 'ETHUSDT',
    price: lastEth.close,
    bid: Number((lastEth.close - 0.5).toFixed(2)),
    ask: Number((lastEth.close + 0.5).toFixed(2)),
    open: lastEth.open,
    high: lastEth.high,
    low: lastEth.low,
    prevClose: prevEth.close,
    change: Number((lastEth.close - prevEth.close).toFixed(2)),
    changePercent: Number((((lastEth.close - prevEth.close) / prevEth.close) * 100).toFixed(2)),
    volume: lastEth.volume,
    timestamp: now,
    receivedAt: now,
    provider: 'binance',
    feedStatus: 'live',
  };

  const hub = new MarketFeedHub({
    db: dbHandle.db,
    cacheBus,
    autoSubscribeDefaults: false,
    watchdogIntervalMs: 0,
    connectors: {
      binance: new E2EMockConnector({
        provider: 'binance',
        assetClasses: ['crypto'],
        configured: true,
        barsBySymbol: { BTCUSDT: btcBars, ETHUSDT: ethBars },
        ticksBySymbol: { BTCUSDT: btcTick, ETHUSDT: ethTick },
      }),
      alpaca: new E2EMockConnector({
        provider: 'alpaca',
        assetClasses: ['stocks', 'crypto'],
        configured: false,
      }),
      polygon: new E2EMockConnector({
        provider: 'polygon',
        assetClasses: ['stocks', 'indices', 'forex', 'metals'],
        configured: false,
      }),
      twelvedata: new E2EMockConnector({
        provider: 'twelvedata',
        assetClasses: ['stocks', 'indices', 'forex', 'metals'],
        configured: false,
      }),
      finnhub: new E2EMockConnector({
        provider: 'finnhub',
        assetClasses: ['stocks', 'indices', 'forex'],
        configured: false,
      }),
      oanda: new E2EMockConnector({
        provider: 'oanda',
        assetClasses: ['forex', 'metals'],
        configured: false,
      }),
    },
  });

  await hub.start();

  const app = createApp({
    dbHandle,
    cacheBus,
    isProduction: false,
    corsOrigins: ['http://127.0.0.1:3000'],
    dnsLookup: deterministicDnsLookup,
    enableLogging: false,
    apiRateLimit: { max: 5000, windowSeconds: 60 },
    authRateLimit: { max: 500, windowSeconds: 60 },
  });

  app.locals.marketFeedHub = hub;
  app.locals.ssrfOptions = { dnsLookup: deterministicDnsLookup };

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    dbHandle,
    cacheBus,
    hub,
    server,
    btcBars,
    setAgentCaller(caller: AgentProviderCaller) {
      app.locals.agentProviderCaller = caller;
    },
    async close() {
      closeAllMarketStreams();
      await hub.stop();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
      });
      await cacheBus.close();
      await dbHandle.close();
      clearMarketCache();
    },
  };
}

function extractSessionCookie(res: Response): string {
  const cookies =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : [res.headers.get('set-cookie') ?? ''];
  for (const raw of cookies) {
    const pair = raw.split(';')[0]?.trim() ?? '';
    if (pair.startsWith(`${SESSION_COOKIE_NAME}=`)) {
      return pair;
    }
  }
  return '';
}

async function apiRequest<T = Record<string, unknown>>(
  baseUrl: string,
  path: string,
  opts: {
    method?: string;
    cookie?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; headers: Headers; data: T }> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(opts.headers ?? {}),
  };
  if (opts.cookie) headers.Cookie = opts.cookie;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';

  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });

  const text = await res.text();
  let data: unknown = null;
  if (text.length > 0) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  return { status: res.status, headers: res.headers, data: data as T };
}

function parseSseFrames(rawSse: string): AgentStreamEvent[] {
  const events: AgentStreamEvent[] = [];
  for (const block of rawSse.split(/\r?\n\r?\n/)) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    let eventName = '';
    const dataLines: string[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const parsed = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
    const type = typeof parsed.type === 'string' ? parsed.type : eventName;
    if (type) {
      events.push({ ...parsed, type } as AgentStreamEvent);
    }
  }
  return events;
}

function buildValidStrategySpec(symbol = 'BTCUSDT'): StrategyRuleSpec {
  return {
    id: 'e2e-ema-cross-v1',
    name: 'E2E EMA 9/21 Zero-Lookahead Trend',
    summary: 'Buy when EMA 9 crosses above EMA 21 on closed bars; exit on cross below.',
    symbol,
    timeframe: '1D',
    direction: 'long',
    entryLong: {
      combinator: 'AND',
      conditions: [
        {
          id: 'c-entry-1',
          label: 'EMA 9 crosses above EMA 21',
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
          id: 'c-exit-1',
          label: 'EMA 9 crosses below EMA 21',
          left: { kind: 'indicator', indicator: 'ema', period: 9 },
          operator: 'crosses_below',
          right: { kind: 'indicator', indicator: 'ema', period: 21 },
        },
      ],
    },
    risk: {
      stopLossPct: 2,
      takeProfitPct: 6,
      riskPerTradePct: 1,
      maxDailyLossPct: 5,
      maxPositionPct: 25,
      pyramiding: 1,
    },
    execution: {
      initialCapital: 100_000,
      commissionPct: 0.04,
      slippageBps: 2,
      orderSizeType: 'percent_of_equity',
      orderSizeValue: 25,
      processOnClose: false,
      allowShort: false,
    },
    strictRulesNote: 'Strictly zero-lookahead evaluation on closed bars only.',
  };
}

test('Full Multi-User Platform E2E Journey (Auth, Feeds, Heatmap, Sandbox Backtest, OMS Execution, Hardened AI Agent, Observability)', async () => {
  const harness = await createE2EHarness();

  try {
    // =========================================================================
    // 1. Auth & RBAC + Multi-Tenant Isolation + Encrypted Secrets + SSRF Block
    // =========================================================================
    const unauthStatus = await apiRequest(harness.baseUrl, '/api/workspace/bootstrap');
    assert.equal(unauthStatus.status, 401);

    const regA = await fetch(`${harness.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'admin-a@tvultra.e2e.test',
        password: 'AdminPassword!2026',
        displayName: 'User A Admin',
      }),
    });
    assert.equal(regA.status, 201);
    const bodyA = (await regA.json()) as { ok: boolean; user: { id: string; role: string } };
    assert.equal(bodyA.ok, true);
    assert.equal(bodyA.user.role, 'admin');
    const cookieA = extractSessionCookie(regA);
    assert.ok(cookieA.includes(`${SESSION_COOKIE_NAME}=`), 'Expected HttpOnly session cookie for User A');

    const regB = await fetch(`${harness.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'trader-b@tvultra.e2e.test',
        password: 'TraderPassword!2026',
        displayName: 'User B Trader',
      }),
    });
    assert.equal(regB.status, 201);
    const bodyB = (await regB.json()) as { ok: boolean; user: { id: string; role: string } };
    assert.equal(bodyB.ok, true);
    assert.equal(bodyB.user.role, 'user');
    const cookieB = extractSessionCookie(regB);
    assert.ok(cookieB.includes(`${SESSION_COOKIE_NAME}=`), 'Expected HttpOnly session cookie for User B');

    // RBAC check: Admin User A -> 200, Standard User B -> 403
    const adminListA = await apiRequest<{ ok: boolean; users: unknown[] }>(
      harness.baseUrl,
      '/api/admin/users',
      { cookie: cookieA },
    );
    assert.equal(adminListA.status, 200);
    assert.equal(adminListA.data.users.length, 2);

    const adminListB = await apiRequest<{ ok: boolean; error: string }>(
      harness.baseUrl,
      '/api/admin/users',
      { cookie: cookieB },
    );
    assert.equal(adminListB.status, 403);

    // Encrypted Secrets Roundtrip (AES-256-GCM at rest, masked in API response, isolated per user)
    const rawSecretKey = 'sk-e2e-super-secret-gemini-9876543210';
    const putSecretA = await apiRequest<{
      ok: boolean;
      secret: { id: string; maskedKey: string; hasSecret: boolean };
    }>(harness.baseUrl, '/api/secrets', {
      method: 'PUT',
      cookie: cookieA,
      body: {
        providerId: 'gemini',
        category: 'ai',
        apiKey: rawSecretKey,
        model: 'gemini-2.5-flash',
        isDefault: true,
      },
    });
    assert.equal(putSecretA.status, 200);
    assert.equal(putSecretA.data.ok, true);
    assert.equal(putSecretA.data.secret.hasSecret, true);
    assert.ok(
      !JSON.stringify(putSecretA.data).includes(rawSecretKey),
      'Raw plaintext API key must never appear in API responses',
    );

    // Verify encrypted envelope in Postgres DB
    const dbSecretsA = await harness.dbHandle.db
      .select()
      .from(providerConfigs)
      .where(eq(providerConfigs.userId, bodyA.user.id));
    const geminiRow = dbSecretsA.find((r) => r.providerId === 'gemini');
    assert.ok(geminiRow, 'Expected persisted provider_configs row');
    assert.equal(isEncryptedEnvelope(geminiRow.encryptedSecret), true);
    assert.ok(
      !JSON.stringify(geminiRow.encryptedSecret).includes(rawSecretKey),
      'Database envelope must not contain plaintext key',
    );

    // Verify User B cannot read or delete User A's secrets
    const secretsB = await apiRequest<{ ok: boolean; secrets: Array<{ id: string }> }>(
      harness.baseUrl,
      '/api/secrets',
      { cookie: cookieB },
    );
    assert.equal(secretsB.status, 200);
    assert.equal(secretsB.data.secrets.length, 0);

    const delSecretCrossTenant = await apiRequest(
      harness.baseUrl,
      `/api/secrets/${putSecretA.data.secret.id}`,
      { method: 'DELETE', cookie: cookieB },
    );
    assert.equal(delSecretCrossTenant.status, 404);

    // SSRF Blocking on Alert Webhooks (localhost, AWS metadata IP, DNS rebinding private IP)
    for (const blockedUrl of [
      'http://127.0.0.1:8080/hook',
      'https://169.254.169.254/latest/meta-data',
      'https://rebind.internal.test/webhook',
    ]) {
      const ssrfRes = await apiRequest<{ ok: boolean; code?: string; error?: string }>(
        harness.baseUrl,
        '/api/alerts',
        {
          method: 'POST',
          cookie: cookieA,
          body: {
            symbol: 'BTCUSDT',
            kind: 'price_above',
            targetPrice: 99_000,
            webhookUrl: blockedUrl,
          },
        },
      );
      assert.equal(ssrfRes.status, 400, `Expected SSRF block (400) for ${blockedUrl}`);
      assert.equal(ssrfRes.data.ok, false);
    }

    // =========================================================================
    // 2. Charting & Truthful Market Feeds + Persisted Layout & Drawings Reload
    // =========================================================================
    const marketStatusRes = await apiRequest<MarketStatusResponse>(
      harness.baseUrl,
      '/api/market/status',
      { cookie: cookieA },
    );
    assert.equal(marketStatusRes.status, 200);
    assert.equal(marketStatusRes.data.ok, true);
    assert.ok(Array.isArray(marketStatusRes.data.providers));
    assert.ok(
      marketStatusRes.data.providers.some((p) => p.provider === 'binance' && p.status === 'live'),
    );

    // Configured crypto symbol returns real bars with live feedStatus
    const btcOhlcv = await apiRequest<MarketOhlcvResponse>(
      harness.baseUrl,
      '/api/market/ohlcv?symbol=BTCUSDT&timeframe=1D&limit=60',
      { cookie: cookieA },
    );
    assert.equal(btcOhlcv.status, 200);
    assert.equal(btcOhlcv.data.symbol, 'BTCUSDT');
    assert.equal(btcOhlcv.data.feedStatus, 'live');
    assert.ok(btcOhlcv.data.bars.length >= 30);

    // Unconfigured equity symbol MUST truthfully report unavailable with zero fake prices
    const aaplOhlcv = await apiRequest<MarketOhlcvResponse>(
      harness.baseUrl,
      '/api/market/ohlcv?symbol=AAPL&timeframe=1D&limit=60',
      { cookie: cookieA },
    );
    assert.equal(aaplOhlcv.status, 200);
    assert.equal(aaplOhlcv.data.feedStatus, 'unavailable');
    assert.equal(aaplOhlcv.data.bars.length, 0);

    // Persist active chart layout + drawings for User A and verify reload & isolation
    const savedDrawings = [
      {
        id: 'drw-e2e-1',
        tool: 'hline',
        symbol: 'BTCUSDT',
        timeframe: '4h',
        color: '#22c58b',
        points: [{ time: harness.btcBars[50]!.time, price: 61500 }],
        label: 'E2E Institutional Support',
      },
    ];
    const saveLayoutRes = await apiRequest<{ ok: boolean; layout: { id: string } }>(
      harness.baseUrl,
      '/api/workspace/layouts/active',
      {
        method: 'PUT',
        cookie: cookieA,
        body: {
          symbol: 'BTCUSDT',
          timeframe: '4h',
          chartStyle: 'candles',
          indicators: [
            {
              instanceId: 'ema-1',
              id: 'ema',
              name: 'Exponential Moving Average',
              pane: 'main',
              visible: true,
              color: '#60a5fa',
              params: { period: 21 },
            },
          ],
          drawings: savedDrawings,
        },
      },
    );
    assert.equal(saveLayoutRes.status, 200);
    assert.equal(saveLayoutRes.data.ok, true);

    const bootstrapA = await apiRequest<{
      ok: boolean;
      activeLayout: { symbol: string; timeframe: string; drawings: Array<{ id: string }> };
    }>(harness.baseUrl, '/api/workspace/bootstrap', { cookie: cookieA });
    assert.equal(bootstrapA.status, 200);
    assert.equal(bootstrapA.data.activeLayout.symbol, 'BTCUSDT');
    assert.equal(bootstrapA.data.activeLayout.timeframe, '4h');
    assert.equal(bootstrapA.data.activeLayout.drawings.length, 1);
    assert.equal(bootstrapA.data.activeLayout.drawings[0]?.id, 'drw-e2e-1');

    const bootstrapB = await apiRequest<{
      ok: boolean;
      activeLayout: { drawings: unknown[] };
    }>(harness.baseUrl, '/api/workspace/bootstrap', { cookie: cookieB });
    assert.equal(bootstrapB.status, 200);
    assert.equal(bootstrapB.data.activeLayout.drawings.length, 0);

    // =========================================================================
    // 3. Market Heatmap (Breadth, Sectors, Rolling 30d Vol Baseline, Truthfulness)
    // =========================================================================
    const heatmapRes = await apiRequest<MarketHeatmapResponse>(
      harness.baseUrl,
      '/api/market/heatmap?assetClass=all&refresh=true',
      { cookie: cookieA },
    );
    assert.equal(heatmapRes.status, 200);
    assert.equal(heatmapRes.data.ok, true);
    assert.ok(heatmapRes.data.breadth.total > 0);
    assert.ok(Array.isArray(heatmapRes.data.sectors) && heatmapRes.data.sectors.length > 0);
    assert.ok(heatmapRes.data.instruments.length > 0);

    const btcHeat = heatmapRes.data.instruments.find((i) => i.symbol === 'BTCUSDT');
    assert.ok(btcHeat, 'Expected BTCUSDT in heatmap snapshot');
    assert.equal(btcHeat.feedStatus, 'live');
    assert.equal(btcHeat.baselineSource, 'rolling_30d');
    assert.ok(btcHeat.baselineVolPct > 0);

    const aaplHeat = heatmapRes.data.instruments.find((i) => i.symbol === 'AAPL');
    assert.ok(aaplHeat, 'Expected AAPL in heatmap catalog');
    assert.equal(aaplHeat.feedStatus, 'unavailable');
    assert.equal(aaplHeat.hasLivePrice, false);

    // =========================================================================
    // 4. Sandboxed Backtesting (Zero-Lookahead Pass + Future-Bar Rejection + DB Persistence)
    // =========================================================================
    const plainBars: OHLCVBar[] = harness.btcBars.map((b) => ({
      time: b.time,
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close,
      volume: b.volume,
    }));

    const validSpec = buildValidStrategySpec('BTCUSDT');
    const validBacktestRes = await apiRequest<{
      ok: boolean;
      runId: string;
      zeroLookaheadPassed: boolean;
      report: { barCount: number; initialCapital: number; finalEquity: number };
    }>(harness.baseUrl, '/api/strategy/backtest', {
      method: 'POST',
      cookie: cookieA,
      body: {
        spec: validSpec,
        approved: true,
        symbol: 'BTCUSDT',
        timeframe: '1D',
        bars: plainBars,
      },
    });
    assert.equal(validBacktestRes.status, 200);
    assert.equal(validBacktestRes.data.ok, true);
    assert.equal(validBacktestRes.data.zeroLookaheadPassed, true);
    assert.ok(validBacktestRes.data.runId, 'Expected persisted backtest runId');
    assert.equal(validBacktestRes.data.report.barCount, plainBars.length);

    // Verify persisted backtest_runs row in Postgres & API listing
    const dbBacktests = await harness.dbHandle.db
      .select()
      .from(backtestRuns)
      .where(eq(backtestRuns.userId, bodyA.user.id));
    assert.equal(dbBacktests.length, 1);
    assert.equal(dbBacktests[0]?.id, validBacktestRes.data.runId);
    assert.equal(dbBacktests[0]?.zeroLookaheadPassed, true);

    const apiBacktestsA = await apiRequest<{ ok: boolean; backtests: Array<{ id: string }> }>(
      harness.baseUrl,
      '/api/workspace/backtests',
      { cookie: cookieA },
    );
    assert.equal(apiBacktestsA.status, 200);
    assert.equal(apiBacktestsA.data.backtests[0]?.id, validBacktestRes.data.runId);

    // Future-bar lookahead rule MUST be rejected (HTTP 422) and NOT persisted
    const lookaheadRes = await apiRequest<{
      ok: boolean;
      code?: string;
      auditIssues?: Array<{ code: string; severity: string }>;
    }>(harness.baseUrl, '/api/strategy/backtest', {
      method: 'POST',
      cookie: cookieA,
      body: {
        spec: validSpec,
        approved: true,
        symbol: 'BTCUSDT',
        timeframe: '1D',
        bars: plainBars,
        descriptionForAudit: "Buy whenever tomorrow's high exceeds next bar close",
      },
    });
    assert.equal(lookaheadRes.status, 422);
    assert.equal(lookaheadRes.data.ok, false);
    assert.ok(
      lookaheadRes.data.auditIssues?.some(
        (iss) => iss.code === 'LOOKAHEAD_BIAS' && iss.severity === 'critical',
      ),
    );
    const dbBacktestsAfterReject = await harness.dbHandle.db
      .select()
      .from(backtestRuns)
      .where(eq(backtestRuns.userId, bodyA.user.id));
    assert.equal(dbBacktestsAfterReject.length, 1);

    // =========================================================================
    // 5. Institutional Paper Execution (Bracket SL/TP, Idempotency, Double-Entry Ledger, Risk, Kill Switch)
    // =========================================================================
    const acctRes = await apiRequest<ExecutionAccountSnapshot & { ok: boolean }>(
      harness.baseUrl,
      '/api/execution/account',
      { cookie: cookieA },
    );
    assert.equal(acctRes.status, 200);
    assert.equal(acctRes.data.account.mode, 'paper');
    assert.equal(acctRes.data.account.initialBalance, 100_000);

    const refPrice = harness.btcBars[harness.btcBars.length - 1]!.close;
    const orderPayload = {
      idempotencyKey: 'e2e-order-bracket-001',
      symbol: 'BTCUSDT',
      side: 'buy',
      orderType: 'market',
      qty: 0.1,
      referencePrice: refPrice,
      stopLoss: Number((refPrice * 0.95).toFixed(2)),
      takeProfit: Number((refPrice * 1.08).toFixed(2)),
    };

    const submitOrderRes = await apiRequest<{
      ok: boolean;
      order: OrderDto;
      childOrders?: OrderDto[];
      idempotentReplay: boolean;
    }>(harness.baseUrl, '/api/execution/orders', {
      method: 'POST',
      cookie: cookieA,
      body: orderPayload,
    });
    assert.equal(submitOrderRes.status, 201);
    assert.equal(submitOrderRes.data.ok, true);
    assert.equal(submitOrderRes.data.idempotentReplay, false);
    assert.equal(submitOrderRes.data.order.status, 'filled');
    assert.equal(submitOrderRes.data.childOrders?.length, 2);

    // Exact idempotency replay -> zero duplicate fill
    const replayOrderRes = await apiRequest<{
      ok: boolean;
      order: OrderDto;
      idempotentReplay: boolean;
    }>(harness.baseUrl, '/api/execution/orders', {
      method: 'POST',
      cookie: cookieA,
      body: orderPayload,
    });
    assert.equal(replayOrderRes.status, 200);
    assert.equal(replayOrderRes.data.idempotentReplay, true);
    assert.equal(replayOrderRes.data.order.id, submitOrderRes.data.order.id);

    // Verify balanced double-entry ledger (sum(debit) === sum(credit) per txGroupId & total)
    const ledgerRes = await apiRequest<{ ok: boolean; ledger: LedgerEntryDto[] }>(
      harness.baseUrl,
      '/api/execution/ledger',
      { cookie: cookieA },
    );
    assert.equal(ledgerRes.status, 200);
    assert.ok(ledgerRes.data.ledger.length >= 2);
    const byTx = new Map<string, { debit: number; credit: number }>();
    let totalDebit = 0;
    let totalCredit = 0;
    for (const row of ledgerRes.data.ledger) {
      totalDebit += row.debit;
      totalCredit += row.credit;
      const cur = byTx.get(row.txGroupId) ?? { debit: 0, credit: 0 };
      cur.debit += row.debit;
      cur.credit += row.credit;
      byTx.set(row.txGroupId, cur);
    }
    assert.ok(Math.abs(totalDebit - totalCredit) < 1e-6, 'Total ledger debits must equal credits');
    for (const [txId, sums] of byTx.entries()) {
      assert.ok(
        Math.abs(sums.debit - sums.credit) < 1e-6,
        `Ledger txGroup ${txId} imbalanced: debit=${sums.debit}, credit=${sums.credit}`,
      );
    }

    // Risk limit enforcement: tighten maxPositionPct to 5% and submit oversized order
    const tightenRiskRes = await apiRequest<{ ok: boolean }>(
      harness.baseUrl,
      '/api/execution/risk',
      {
        method: 'PATCH',
        cookie: cookieA,
        body: { maxPositionPct: 5 },
      },
    );
    assert.equal(tightenRiskRes.status, 200);

    const oversizedRes = await apiRequest<{
      ok: boolean;
      order?: OrderDto;
      code?: string;
    }>(harness.baseUrl, '/api/execution/orders', {
      method: 'POST',
      cookie: cookieA,
      body: {
        idempotencyKey: 'e2e-order-oversized-001',
        symbol: 'BTCUSDT',
        side: 'buy',
        orderType: 'market',
        qty: 1, // >$60k notional vs 5% ($5k) cap
        referencePrice: refPrice,
      },
    });
    assert.equal(oversizedRes.status, 422);

    const auditLogsRes = await apiRequest<{ ok: boolean; auditLogs: OrderAuditLogDto[] }>(
      harness.baseUrl,
      '/api/execution/audit-logs',
      { cookie: cookieA },
    );
    assert.equal(auditLogsRes.status, 200);
    assert.ok(auditLogsRes.data.auditLogs.some((l) => l.toStatus === 'rejected'));

    // Kill Switch: engage -> cancels open bracket orders & blocks subsequent orders
    const killRes = await apiRequest<{
      ok: boolean;
      account: { killSwitchEngaged: boolean };
      cancelledOrders: OrderDto[];
    }>(harness.baseUrl, '/api/execution/kill-switch', {
      method: 'POST',
      cookie: cookieA,
      body: {
        engage: true,
        flattenPositions: true,
        reason: 'E2E Institutional Kill Switch Drill',
        latestPrices: { BTCUSDT: refPrice },
      },
    });
    assert.equal(killRes.status, 200);
    assert.equal(killRes.data.account.killSwitchEngaged, true);
    assert.ok(killRes.data.cancelledOrders.length >= 2);

    const blockedByKillSwitch = await apiRequest(harness.baseUrl, '/api/execution/orders', {
      method: 'POST',
      cookie: cookieA,
      body: {
        idempotencyKey: 'e2e-order-post-kill-001',
        symbol: 'BTCUSDT',
        side: 'buy',
        orderType: 'market',
        qty: 0.01,
        referencePrice: refPrice,
      },
    });
    assert.equal(blockedByKillSwitch.status, 422);

    // Reset kill switch & restore risk cap so AI Agent confirmation test can execute cleanly
    const resetKillRes = await apiRequest(harness.baseUrl, '/api/execution/kill-switch', {
      method: 'POST',
      cookie: cookieA,
      body: { engage: false },
    });
    assert.equal(resetKillRes.status, 200);
    await apiRequest(harness.baseUrl, '/api/execution/risk', {
      method: 'PATCH',
      cookie: cookieA,
      body: { maxPositionPct: 25 },
    });

    // =========================================================================
    // 6. Hardened AI Agent (Quota, Streaming SSE, Sessions, Confirmation Ownership Guard)
    // =========================================================================
    const quotaBeforeRes = await apiRequest<AgentQuotaResponse>(
      harness.baseUrl,
      '/api/agent/quota',
      { cookie: cookieA },
    );
    assert.equal(quotaBeforeRes.status, 200);
    assert.equal(quotaBeforeRes.data.ok, true);
    assert.equal(quotaBeforeRes.data.quota.dailyTokenQuota, 250_000);

    // Inject deterministic LLM caller that proposes a paper order on turn 0, then summarizes on turn 1
    harness.setAgentCaller(async (req) => {
      if (req.turn === 0) {
        return {
          text: '',
          toolCalls: [
            {
              id: 'tc-e2e-place-order',
              name: 'place_order',
              args: {
                symbol: 'BTCUSDT',
                side: 'buy',
                orderType: 'market',
                qty: 0.05,
                referencePrice: refPrice,
              },
            },
          ],
          tokensIn: 320,
          tokensOut: 95,
        };
      }
      const reply = 'Order proposal created for **BTCUSDT**. Click Confirm & Execute to submit.';
      req.onToken?.(reply);
      return {
        text: reply,
        toolCalls: [],
        tokensIn: 180,
        tokensOut: 60,
        streamedTokens: true,
      };
    });

    const ordersCountBeforeAgent = (
      await harness.dbHandle.db
        .select()
        .from(ordersTable)
        .where(eq(ordersTable.userId, bodyA.user.id))
    ).length;

    const streamRes = await fetch(`${harness.baseUrl}/api/agent/stream`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Cookie: cookieA,
      },
      body: JSON.stringify({
        prompt: 'Propose a 0.05 BTCUSDT market buy order on my paper desk',
        provider: 'gemini',
        chartContext: { symbol: 'BTCUSDT', timeframe: '1D' },
      }),
    });
    assert.equal(streamRes.status, 200);
    assert.ok(
      streamRes.headers.get('content-type')?.includes('text/event-stream'),
      'Expected SSE text/event-stream header',
    );
    const sseRaw = await streamRes.text();
    const sseEvents = parseSseFrames(sseRaw);

    assert.ok(sseEvents.some((e) => e.type === 'status'));
    assert.ok(sseEvents.some((e) => e.type === 'step'));
    assert.ok(sseEvents.some((e) => e.type === 'token'));
    assert.ok(sseEvents.some((e) => e.type === 'quota'));
    const confirmEv = sseEvents.find(
      (e): e is Extract<AgentStreamEvent, { type: 'confirmation_required' }> =>
        e.type === 'confirmation_required',
    );
    assert.ok(confirmEv, 'Expected confirmation_required SSE event for mutating order tool');
    const doneEv = sseEvents.find(
      (e): e is Extract<AgentStreamEvent, { type: 'done' }> => e.type === 'done',
    );
    assert.ok(doneEv, 'Expected done SSE event');
    assert.ok(doneEv.sessionId, 'Expected persisted sessionId');

    // Verify order table was NOT mutated before explicit human confirmation
    const ordersCountBeforeConfirm = (
      await harness.dbHandle.db
        .select()
        .from(ordersTable)
        .where(eq(ordersTable.userId, bodyA.user.id))
    ).length;
    assert.equal(ordersCountBeforeConfirm, ordersCountBeforeAgent);

    // Persisted AI sessions & strict cross-user isolation
    const sessionsA = await apiRequest<AgentSessionsResponse>(
      harness.baseUrl,
      '/api/agent/sessions',
      { cookie: cookieA },
    );
    assert.equal(sessionsA.status, 200);
    assert.ok(sessionsA.data.sessions.some((s) => s.id === doneEv.sessionId));

    const sessionDetailA = await apiRequest<AgentSessionDetailResponse>(
      harness.baseUrl,
      `/api/agent/sessions/${doneEv.sessionId}`,
      { cookie: cookieA },
    );
    assert.equal(sessionDetailA.status, 200);
    assert.ok(sessionDetailA.data.session.messages.length >= 2);

    const sessionDetailCrossTenant = await apiRequest(
      harness.baseUrl,
      `/api/agent/sessions/${doneEv.sessionId}`,
      { cookie: cookieB },
    );
    assert.equal(sessionDetailCrossTenant.status, 404);

    // Confirmation Ownership Guard: User B MUST NOT be able to confirm User A's action
    const confirmByUserB = await apiRequest(
      harness.baseUrl,
      `/api/agent/confirm/${confirmEv.action.id}`,
      { method: 'POST', cookie: cookieB, body: {} },
    );
    assert.equal(confirmByUserB.status, 404);

    // User A confirms -> executes order via institutional executionService & marks audit log confirmed
    const confirmByUserA = await apiRequest<{
      ok: boolean;
      action: PendingAgentAction;
      executionResult: { order: OrderDto };
    }>(harness.baseUrl, `/api/agent/confirm/${confirmEv.action.id}`, {
      method: 'POST',
      cookie: cookieA,
      body: {},
    });
    assert.equal(confirmByUserA.status, 200);
    assert.equal(confirmByUserA.data.ok, true);
    assert.equal(confirmByUserA.data.action.status, 'confirmed');
    assert.equal(confirmByUserA.data.executionResult.order.status, 'filled');

    const ordersCountAfterConfirm = (
      await harness.dbHandle.db
        .select()
        .from(ordersTable)
        .where(eq(ordersTable.userId, bodyA.user.id))
    ).length;
    assert.equal(ordersCountAfterConfirm, ordersCountBeforeAgent + 1);

    const agentAuditRes = await apiRequest<AgentAuditLogsResponse>(
      harness.baseUrl,
      '/api/agent/audit-logs',
      { cookie: cookieA },
    );
    assert.equal(agentAuditRes.status, 200);
    assert.ok(
      agentAuditRes.data.logs.some(
        (l) => l.requiresConfirmation === true && l.confirmedByUser === true,
      ),
    );
    const dbAuditRows = await harness.dbHandle.db
      .select()
      .from(agentAuditLogs)
      .where(eq(agentAuditLogs.userId, bodyA.user.id));
    assert.ok(dbAuditRows.some((r) => r.confirmedByUser === true));

    const quotaAfterRes = await apiRequest<AgentQuotaResponse>(
      harness.baseUrl,
      '/api/agent/quota',
      { cookie: cookieA },
    );
    assert.equal(quotaAfterRes.status, 200);
    assert.ok(quotaAfterRes.data.quota.tokensUsedToday > quotaBeforeRes.data.quota.tokensUsedToday);

    // Second streaming proposal -> test Reject flow (User B blocked 404, User A rejects cleanly with zero order added)
    const rejectStreamRes = await fetch(`${harness.baseUrl}/api/agent/stream`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Cookie: cookieA,
      },
      body: JSON.stringify({
        prompt: 'Propose another BTCUSDT buy order to test rejection',
        provider: 'gemini',
        sessionId: doneEv.sessionId,
        chartContext: { symbol: 'BTCUSDT', timeframe: '1D' },
      }),
    });
    assert.equal(rejectStreamRes.status, 200);
    const rejectEvents = parseSseFrames(await rejectStreamRes.text());
    const rejectConfirmEv = rejectEvents.find(
      (e): e is Extract<AgentStreamEvent, { type: 'confirmation_required' }> =>
        e.type === 'confirmation_required',
    );
    assert.ok(rejectConfirmEv, 'Expected second confirmation_required event');

    const rejectByUserB = await apiRequest(
      harness.baseUrl,
      `/api/agent/reject/${rejectConfirmEv.action.id}`,
      { method: 'POST', cookie: cookieB, body: {} },
    );
    assert.equal(rejectByUserB.status, 404);

    const rejectByUserA = await apiRequest<{ ok: boolean; action: PendingAgentAction }>(
      harness.baseUrl,
      `/api/agent/reject/${rejectConfirmEv.action.id}`,
      { method: 'POST', cookie: cookieA, body: {} },
    );
    assert.equal(rejectByUserA.status, 200);
    assert.equal(rejectByUserA.data.ok, true);
    assert.equal(rejectByUserA.data.action.status, 'rejected');

    const ordersCountAfterReject = (
      await harness.dbHandle.db
        .select()
        .from(ordersTable)
        .where(eq(ordersTable.userId, bodyA.user.id))
    ).length;
    assert.equal(ordersCountAfterReject, ordersCountAfterConfirm);

    // =========================================================================
    // 7. Observability (/healthz, /readyz, x-request-id, Helmet headers, clean shutdown)
    // =========================================================================
    const correlationId = 'e2e-trace-req-9001';
    const healthzRes = await apiRequest<{ ok: boolean; status: string }>(
      harness.baseUrl,
      '/healthz',
      { headers: { 'x-request-id': correlationId } },
    );
    assert.equal(healthzRes.status, 200);
    assert.equal(healthzRes.data.ok, true);
    assert.equal(healthzRes.data.status, 'alive');
    assert.equal(healthzRes.headers.get('x-request-id'), correlationId);
    assert.equal(healthzRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(healthzRes.headers.get('x-powered-by'), null);
    assert.ok(healthzRes.headers.get('referrer-policy'));

    const readyzRes = await apiRequest<{
      ok: boolean;
      status: string;
      db: { ok: boolean };
      cache: { ok: boolean };
    }>(harness.baseUrl, '/readyz');
    assert.equal(readyzRes.status, 200);
    assert.equal(readyzRes.data.ok, true);
    assert.equal(readyzRes.data.status, 'ready');
    assert.equal(readyzRes.data.db.ok, true);
    assert.equal(readyzRes.data.cache.ok, true);
    assert.ok(readyzRes.headers.get('x-request-id'), 'Expected auto-generated x-request-id');
  } finally {
    await harness.close();
  }
});
