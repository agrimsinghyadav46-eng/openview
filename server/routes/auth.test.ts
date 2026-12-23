import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { createApp, type CreateAppOptions } from '../app.js';
import { createCacheBus } from '../cache/redisBus.js';
import { createDb, runMigrations } from '../db/client.js';
import {
  chartLayouts,
  providerConfigs,
  tradingAccounts,
  watchlists,
} from '../db/schema.js';
import { SESSION_COOKIE_NAME } from '../middleware/auth.js';
import { isEncryptedEnvelope } from '../security/cryptoEnvelope.js';
import type { DnsLookupFn } from '../security/ssrf.js';

const testDnsLookup: DnsLookupFn = async (hostname) => {
  if (hostname === 'rebind.internal.test') {
    return [{ address: '10.0.0.9', family: 4 }];
  }
  return [{ address: '93.184.216.34', family: 4 }];
};

interface TestHarness {
  baseUrl: string;
  dbHandle: ReturnType<typeof createDb>;
  cacheBus: ReturnType<typeof createCacheBus>;
  close: () => Promise<void>;
}

async function startTestApp(
  overrides?: Partial<CreateAppOptions>,
): Promise<TestHarness> {
  const dbHandle = createDb({ memory: true });
  await runMigrations(dbHandle);
  const cacheBus = createCacheBus({ mode: 'memory', sweepIntervalMs: 0 });

  const app = createApp({
    dbHandle,
    cacheBus,
    isProduction: false,
    corsOrigins: ['https://terminal.tvultra.io'],
    dnsLookup: testDnsLookup,
    enableLogging: false,
    apiRateLimit: { max: 5000, windowSeconds: 60 },
    authRateLimit: { max: 200, windowSeconds: 60 },
    ...overrides,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    dbHandle,
    cacheBus,
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
      });
      await cacheBus.close();
      await dbHandle.close();
    },
  };
}

function extractSessionCookiePair(res: Response): string {
  const rawHeaders =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : [res.headers.get('set-cookie') ?? ''];

  for (const header of rawHeaders) {
    const firstPart = header.split(';')[0]?.trim() ?? '';
    if (firstPart.startsWith(`${SESSION_COOKIE_NAME}=`)) {
      return firstPart;
    }
  }
  return '';
}

function extractSessionTokenValue(cookiePair: string): string {
  const idx = cookiePair.indexOf('=');
  return idx >= 0 ? decodeURIComponent(cookiePair.slice(idx + 1)) : '';
}

async function registerViaApi(
  baseUrl: string,
  payload: { email: string; password: string; displayName: string },
) {
  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = (await res.json()) as Record<string, unknown>;
  const cookie = extractSessionCookiePair(res);
  const token = extractSessionTokenValue(cookie);
  return { res, body, cookie, token };
}

test('Auth lifecycle: register, default provisioning, login, /me, Bearer auth, sessions, logout, and 401 protection', async () => {
  const harness = await startTestApp();
  try {
    // 1. GET /api/auth/me unauthenticated MUST return 200 (never 401)
    const meAnon = await fetch(`${harness.baseUrl}/api/auth/me`);
    assert.equal(meAnon.status, 200);
    const meAnonBody = (await meAnon.json()) as {
      ok: boolean;
      authenticated: boolean;
      user: unknown;
    };
    assert.deepEqual(meAnonBody, { ok: true, authenticated: false, user: null });

    // 2. Protected routes return 401 UNAUTHORIZED when unauthenticated
    const protectedEndpoints = [
      '/api/connections',
      '/api/secrets',
      '/api/providers',
      '/api/agent/status',
      '/api/market/symbols',
      '/api/market/stream?symbol=AAPL&timeframe=1D',
      '/api/workspace/bootstrap',
      '/api/alerts',
      '/api/bigquery/presets',
      '/api/paper/state',
      '/api/admin/users',
    ];
    for (const endpoint of protectedEndpoints) {
      const r = await fetch(`${harness.baseUrl}${endpoint}`);
      assert.equal(r.status, 401, `Expected 401 for unauthenticated ${endpoint}`);
      const json = (await r.json()) as { ok: boolean; error: string };
      assert.equal(json.ok, false);
      assert.equal(json.error, 'UNAUTHORIZED');
    }

    // 3. Reject weak password (<8 chars)
    const weakReg = await fetch(`${harness.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'short@tvultra.test',
        password: 'short',
        displayName: 'Short',
      }),
    });
    assert.equal(weakReg.status, 400);

    // 4. Register first user -> gets role 'admin' + HttpOnly cookie + provisioned defaults
    const regAdmin = await registerViaApi(harness.baseUrl, {
      email: 'Founder@TVUltra.test',
      password: 'InstitutionalPassword!99',
      displayName: 'Founder Admin',
    });
    assert.equal(regAdmin.res.status, 201);
    assert.ok(regAdmin.cookie.startsWith(`${SESSION_COOKIE_NAME}=`));
    const rawSetCookie = regAdmin.res.headers.get('set-cookie') ?? '';
    assert.match(rawSetCookie, /HttpOnly/i);
    assert.match(rawSetCookie, /SameSite=Lax/i);
    assert.match(rawSetCookie, /Path=\//i);

    const adminUser = regAdmin.body.user as {
      id: string;
      email: string;
      displayName: string;
      role: string;
      dailyTokenQuota: number;
      passwordHash?: string;
    };
    assert.equal(adminUser.email, 'founder@tvultra.test');
    assert.equal(adminUser.role, 'admin');
    assert.equal(adminUser.passwordHash, undefined);

    // Verify Postgres provisioned default paper tradingAccount ($100,000), watchlist, and chartLayout
    const [accounts, lists, layouts] = await Promise.all([
      harness.dbHandle.db
        .select()
        .from(tradingAccounts)
        .where(eq(tradingAccounts.userId, adminUser.id)),
      harness.dbHandle.db
        .select()
        .from(watchlists)
        .where(eq(watchlists.userId, adminUser.id)),
      harness.dbHandle.db
        .select()
        .from(chartLayouts)
        .where(eq(chartLayouts.userId, adminUser.id)),
    ]);
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0].mode, 'paper');
    assert.equal(accounts[0].initialBalance, 100_000);
    assert.equal(accounts[0].cashBalance, 100_000);
    assert.equal(lists.length, 1);
    assert.ok(lists[0].symbols.includes('AAPL'));
    assert.equal(layouts.length, 1);
    assert.equal(layouts[0].isDefault, true);

    // 5. Duplicate email rejected with 409
    const dupReg = await registerViaApi(harness.baseUrl, {
      email: 'founder@tvultra.test',
      password: 'AnotherPassword!99',
      displayName: 'Duplicate',
    });
    assert.equal(dupReg.res.status, 409);

    // 6. GET /api/auth/me works with cookie AND with Bearer token
    const meCookie = await fetch(`${harness.baseUrl}/api/auth/me`, {
      headers: { Cookie: regAdmin.cookie },
    });
    assert.equal(meCookie.status, 200);
    const meCookieJson = (await meCookie.json()) as {
      ok: boolean;
      authenticated: boolean;
      user: { id: string; role: string };
    };
    assert.equal(meCookieJson.authenticated, true);
    assert.equal(meCookieJson.user.id, adminUser.id);

    const meBearer = await fetch(`${harness.baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${regAdmin.token}` },
    });
    assert.equal(meBearer.status, 200);
    const meBearerJson = (await meBearer.json()) as { authenticated: boolean; user: { id: string } };
    assert.equal(meBearerJson.authenticated, true);
    assert.equal(meBearerJson.user.id, adminUser.id);

    // 7. Login rejects wrong password & unknown email with 401; accepts right password
    const badLogin = await fetch(`${harness.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'founder@tvultra.test', password: 'WrongPassword123' }),
    });
    assert.equal(badLogin.status, 401);

    const unknownLogin = await fetch(`${harness.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'nobody@tvultra.test', password: 'WrongPassword123' }),
    });
    assert.equal(unknownLogin.status, 401);

    const goodLogin = await fetch(`${harness.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'founder@tvultra.test',
        password: 'InstitutionalPassword!99',
      }),
    });
    assert.equal(goodLogin.status, 200);
    const secondCookie = extractSessionCookiePair(goodLogin);
    assert.ok(secondCookie);

    // 8. Sessions listing & cross-tenant revocation isolation
    const sessionsRes = await fetch(`${harness.baseUrl}/api/auth/sessions`, {
      headers: { Cookie: secondCookie },
    });
    assert.equal(sessionsRes.status, 200);
    const sessionsJson = (await sessionsRes.json()) as {
      ok: boolean;
      sessions: Array<{ id: string; current: boolean }>;
    };
    assert.equal(sessionsJson.sessions.length, 2);
    assert.equal(sessionsJson.sessions.filter((s) => s.current).length, 1);

    // Register second user (gets role 'user') and ensure they cannot revoke Admin's session
    const regUser = await registerViaApi(harness.baseUrl, {
      email: 'trader@tvultra.test',
      password: 'TraderPassword!42',
      displayName: 'Regular Trader',
    });
    assert.equal(regUser.res.status, 201);
    assert.equal((regUser.body.user as { role: string }).role, 'user');

    const crossDeleteSession = await fetch(
      `${harness.baseUrl}/api/auth/sessions/${sessionsJson.sessions[0].id}`,
      {
        method: 'DELETE',
        headers: { Cookie: regUser.cookie },
      },
    );
    assert.equal(crossDeleteSession.status, 404);

    // 9. Logout revokes session in DB and invalidates cookie immediately
    const logoutRes = await fetch(`${harness.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: regAdmin.cookie },
    });
    assert.equal(logoutRes.status, 200);

    const afterLogoutProtected = await fetch(`${harness.baseUrl}/api/providers`, {
      headers: { Cookie: regAdmin.cookie },
    });
    assert.equal(afterLogoutProtected.status, 401);

    // Second login session remains valid
    const secondSessionStillValid = await fetch(`${harness.baseUrl}/api/providers`, {
      headers: { Cookie: secondCookie },
    });
    assert.equal(secondSessionStillValid.status, 200);
  } finally {
    await harness.close();
  }
});

test('RBAC Admin endpoints enforce 403 for user vs 200 for admin and never return passwordHash', async () => {
  const harness = await startTestApp();
  try {
    const admin = await registerViaApi(harness.baseUrl, {
      email: 'admin@tvultra.test',
      password: 'AdminPassword!123',
      displayName: 'Admin One',
    });
    const regular = await registerViaApi(harness.baseUrl, {
      email: 'analyst@tvultra.test',
      password: 'AnalystPassword!123',
      displayName: 'Analyst Two',
    });
    const regularUser = regular.body.user as { id: string; role: string };
    assert.equal(regularUser.role, 'user');

    // Regular user gets 403 FORBIDDEN on admin endpoints
    const userListAttempt = await fetch(`${harness.baseUrl}/api/admin/users`, {
      headers: { Cookie: regular.cookie },
    });
    assert.equal(userListAttempt.status, 403);
    const forbiddenJson = (await userListAttempt.json()) as { ok: boolean; error: string };
    assert.equal(forbiddenJson.ok, false);
    assert.equal(forbiddenJson.error, 'FORBIDDEN');

    const userPromoteAttempt = await fetch(
      `${harness.baseUrl}/api/admin/users/${regularUser.id}/role`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: regular.cookie },
        body: JSON.stringify({ role: 'admin' }),
      },
    );
    assert.equal(userPromoteAttempt.status, 403);

    // Admin gets 200 and zero passwordHash leakage
    const adminList = await fetch(`${harness.baseUrl}/api/admin/users`, {
      headers: { Cookie: admin.cookie },
    });
    assert.equal(adminList.status, 200);
    const listText = await adminList.text();
    assert.equal(listText.includes('passwordHash'), false);
    assert.equal(listText.includes('scrypt$'), false);
    const listJson = JSON.parse(listText) as { ok: boolean; users: Array<{ id: string }> };
    assert.equal(listJson.users.length, 2);

    // Admin promotes regular user -> regular user can now access /api/admin/users
    const promoteRes = await fetch(
      `${harness.baseUrl}/api/admin/users/${regularUser.id}/role`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
        body: JSON.stringify({ role: 'admin' }),
      },
    );
    assert.equal(promoteRes.status, 200);
    const promotedJson = (await promoteRes.json()) as { ok: boolean; user: { role: string } };
    assert.equal(promotedJson.user.role, 'admin');

    const nowAdminAttempt = await fetch(`${harness.baseUrl}/api/admin/users`, {
      headers: { Cookie: regular.cookie },
    });
    assert.equal(nowAdminAttempt.status, 200);
  } finally {
    await harness.close();
  }
});

test('Encrypted Secrets at rest (AES-256-GCM), zero raw key leakage, cross-tenant isolation, and SSRF blocking', async () => {
  const harness = await startTestApp();
  try {
    const alice = await registerViaApi(harness.baseUrl, {
      email: 'alice.sec@tvultra.test',
      password: 'AlicePassword!123',
      displayName: 'Alice',
    });
    const bob = await registerViaApi(harness.baseUrl, {
      email: 'bob.sec@tvultra.test',
      password: 'BobPassword!123',
      displayName: 'Bob',
    });

    const aliceClaudeKey = 'sk-ant-alice-top-secret-99887766';
    const aliceAlpacaFeedKey = 'PKALICEFEED1234567890';
    const aliceAlpacaBrokerKey = 'PKALICEBROKER09876543';
    const aliceAlpacaBrokerSecret = 'SKALICEBROKERSECRET99999';

    // Save AI provider key via /api/providers
    const saveAi = await fetch(`${harness.baseUrl}/api/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({
        provider: 'claude',
        apiKey: aliceClaudeKey,
        model: 'claude-sonnet-4-5',
        setActive: true,
      }),
    });
    assert.equal(saveAi.status, 200);
    const saveAiText = await saveAi.text();
    assert.equal(saveAiText.includes(aliceClaudeKey), false);

    // Save both market_data AND broker credentials for 'alpaca' (verifies no label collision)
    const saveFeed = await fetch(`${harness.baseUrl}/api/secrets`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({
        providerId: 'alpaca',
        category: 'market_data',
        apiKey: aliceAlpacaFeedKey,
        baseUrl: 'https://data.alpaca.markets/v2',
      }),
    });
    assert.equal(saveFeed.status, 200);
    const saveFeedText = await saveFeed.text();
    assert.equal(saveFeedText.includes(aliceAlpacaFeedKey), false);
    const savedFeed = (JSON.parse(saveFeedText) as { ok: boolean; secret: { id: string; encrypted: boolean; maskedKey: string } }).secret;
    assert.equal(savedFeed.encrypted, true);
    assert.equal(savedFeed.maskedKey, 'PKAL••••7890');

    const saveBroker = await fetch(`${harness.baseUrl}/api/secrets`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({
        providerId: 'alpaca',
        category: 'broker',
        apiKey: aliceAlpacaBrokerKey,
        apiSecret: aliceAlpacaBrokerSecret,
        baseUrl: 'https://paper-api.alpaca.markets/v2',
      }),
    });
    assert.equal(saveBroker.status, 200);
    const saveBrokerText = await saveBroker.text();
    assert.equal(saveBrokerText.includes(aliceAlpacaBrokerKey), false);
    assert.equal(saveBrokerText.includes(aliceAlpacaBrokerSecret), false);

    // Save valid public HTTPS webhook
    const saveWebhook = await fetch(`${harness.baseUrl}/api/secrets`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({
        providerId: 'discord-alerts',
        category: 'webhook',
        baseUrl: 'https://hooks.example.com/alerts',
        apiSecret: 'whsec_alice_signing_secret_1234',
      }),
    });
    assert.equal(saveWebhook.status, 200);

    // Inspect Postgres directly: verify AES-256-GCM envelope encryption & zero plaintext at rest
    const aliceUser = alice.body.user as { id: string };
    const dbRows = await harness.dbHandle.db
      .select()
      .from(providerConfigs)
      .where(eq(providerConfigs.userId, aliceUser.id));
    assert.equal(dbRows.length, 4);

    const serializedDb = JSON.stringify(dbRows);
    for (const secretVal of [
      aliceClaudeKey,
      aliceAlpacaFeedKey,
      aliceAlpacaBrokerKey,
      aliceAlpacaBrokerSecret,
      'whsec_alice_signing_secret_1234',
    ]) {
      assert.equal(
        serializedDb.includes(secretVal),
        false,
        `Plaintext secret must never exist in Postgres rows: ${secretVal}`,
      );
    }
    for (const row of dbRows) {
      assert.equal(isEncryptedEnvelope(row.encryptedSecret), true);
    }

    // Cross-tenant isolation: Bob sees ZERO of Alice's secrets and cannot delete them
    const bobSecretsRes = await fetch(`${harness.baseUrl}/api/secrets`, {
      headers: { Cookie: bob.cookie },
    });
    assert.equal(bobSecretsRes.status, 200);
    const bobSecretsJson = (await bobSecretsRes.json()) as {
      ok: boolean;
      secrets: unknown[];
    };
    assert.equal(bobSecretsJson.secrets.length, 0);

    const bobDeleteAliceSecret = await fetch(
      `${harness.baseUrl}/api/secrets/${savedFeed.id}`,
      {
        method: 'DELETE',
        headers: { Cookie: bob.cookie },
      },
    );
    assert.equal(bobDeleteAliceSecret.status, 404);

    // Alice can delete her own secret
    const aliceDeleteOwn = await fetch(
      `${harness.baseUrl}/api/secrets/${savedFeed.id}`,
      {
        method: 'DELETE',
        headers: { Cookie: alice.cookie },
      },
    );
    assert.equal(aliceDeleteOwn.status, 200);

    // SSRF blocking on OpenCode URL (/api/providers & /api/connections) and webhooks (/api/secrets)
    const ssrfUrls = [
      'http://opencode.example.com',
      'https://localhost:4096',
      'https://127.0.0.1:4096',
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.5:8080',
      'https://[::1]:4096',
      'https://rebind.internal.test/hook',
    ];

    for (const badUrl of ssrfUrls) {
      const ocRes = await fetch(`${harness.baseUrl}/api/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({ provider: 'opencode', serverUrl: badUrl }),
      });
      assert.equal(ocRes.status, 400, `Expected 400 SSRF block for OpenCode URL: ${badUrl}`);

      const whRes = await fetch(`${harness.baseUrl}/api/secrets`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({
          providerId: 'ssrf-hook',
          category: 'webhook',
          baseUrl: badUrl,
        }),
      });
      assert.equal(whRes.status, 400, `Expected 400 SSRF block for webhook URL: ${badUrl}`);

      const connRes = await fetch(`${harness.baseUrl}/api/connections`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({ opencode: { serverUrl: badUrl } }),
      });
      assert.equal(connRes.status, 400, `Expected 400 SSRF block for /api/connections URL: ${badUrl}`);
    }
  } finally {
    await harness.close();
  }
});

test('Express hardening: Helmet headers, CORS allowlist, distributed rate limiter, SSE cookie auth, and /healthz + /readyz', async () => {
  const harness = await startTestApp({
    authRateLimit: { max: 3, windowSeconds: 60 },
  });
  try {
    // 1. /healthz and /readyz + Helmet + x-request-id headers
    const healthz = await fetch(`${harness.baseUrl}/healthz`, {
      headers: { Origin: 'https://terminal.tvultra.io' },
    });
    assert.equal(healthz.status, 200);
    assert.equal(healthz.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(healthz.headers.get('x-frame-options'), 'DENY');
    assert.ok(healthz.headers.get('content-security-policy'));
    assert.ok(healthz.headers.get('x-request-id'));
    assert.equal(healthz.headers.get('x-powered-by'), null);
    assert.equal(
      healthz.headers.get('access-control-allow-origin'),
      'https://terminal.tvultra.io',
    );
    assert.equal(healthz.headers.get('access-control-allow-credentials'), 'true');

    // Disallowed origin does NOT receive Access-Control-Allow-Origin
    const untrustedCors = await fetch(`${harness.baseUrl}/healthz`, {
      headers: { Origin: 'https://evil-attacker.example' },
    });
    assert.equal(untrustedCors.status, 200);
    assert.equal(untrustedCors.headers.get('access-control-allow-origin'), null);

    const readyz = await fetch(`${harness.baseUrl}/readyz`);
    assert.equal(readyz.status, 200);
    const readyBody = (await readyz.json()) as {
      ok: boolean;
      status: string;
      db: { ok: boolean };
      cache: { ok: boolean };
    };
    assert.equal(readyBody.ok, true);
    assert.equal(readyBody.status, 'ready');
    assert.equal(readyBody.db.ok, true);
    assert.equal(readyBody.cache.ok, true);

    const apiHealth = await fetch(`${harness.baseUrl}/api/health`);
    assert.equal(apiHealth.status, 200);

    // 2. Distributed auth rate limit returns 429 on 4th attempt
    const reg = await registerViaApi(harness.baseUrl, {
      email: 'ratelimit@tvultra.test',
      password: 'StrongPassword!123',
      displayName: 'Rate Tester',
    });
    assert.equal(reg.res.status, 201); // attempt 1

    const login2 = await fetch(`${harness.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'ratelimit@tvultra.test', password: 'bad' }),
    });
    assert.equal(login2.status, 401); // attempt 2

    const login3 = await fetch(`${harness.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'ratelimit@tvultra.test', password: 'bad' }),
    });
    assert.equal(login3.status, 401); // attempt 3

    const login4 = await fetch(`${harness.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'ratelimit@tvultra.test', password: 'bad' }),
    });
    assert.equal(login4.status, 429); // attempt 4 blocked
    assert.ok(login4.headers.get('retry-after'));
    const rateBody = (await login4.json()) as { ok: boolean; error: string };
    assert.equal(rateBody.ok, false);
    assert.equal(rateBody.error, 'RATE_LIMITED');

    // 3. Authenticated SSE /api/market/stream accepts session cookie and streams initial status event
    const ac = new AbortController();
    const sseRes = await fetch(
      `${harness.baseUrl}/api/market/stream?symbol=AAPL&timeframe=1D`,
      {
        headers: { Cookie: reg.cookie },
        signal: ac.signal,
      },
    );
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/i);
    const reader = sseRes.body!.getReader();
    const firstChunk = await reader.read();
    const decoded = new TextDecoder().decode(firstChunk.value);
    assert.match(decoded, /event: status|connected/);
    ac.abort();
    await reader.cancel().catch(() => {});

    // 4. /readyz degrades to 503 when DB is closed
    await harness.dbHandle.close();
    const degradedReady = await fetch(`${harness.baseUrl}/readyz`);
    assert.equal(degradedReady.status, 503);
    const degradedJson = (await degradedReady.json()) as { ok: boolean; status: string };
    assert.equal(degradedJson.ok, false);
    assert.equal(degradedJson.status, 'degraded');
  } finally {
    await harness.close();
  }
});
