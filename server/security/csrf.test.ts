import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp, type CreateAppOptions } from '../app.js';
import { createCacheBus } from '../cache/redisBus.js';
import { createDb, runMigrations } from '../db/client.js';
import { SESSION_COOKIE_NAME } from '../middleware/auth.js';
import { CSRF_COOKIE_NAME } from '../middleware/csrf.js';
import type { DnsLookupFn } from './ssrf.js';

const testDnsLookup: DnsLookupFn = async (hostname) => {
  if (hostname === 'rebind.internal.test') {
    return [{ address: '10.0.0.9', family: 4 }];
  }
  return [{ address: '93.184.216.34', family: 4 }];
};

interface TestHarness {
  baseUrl: string;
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
    authRateLimit: { max: 500, windowSeconds: 60 },
    ...overrides,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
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

function extractCookiePair(res: Response, name: string): string {
  const rawHeaders =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : [res.headers.get('set-cookie') ?? ''];
  for (const header of rawHeaders) {
    const firstPart = (header ?? '').split(';')[0]?.trim() ?? '';
    if (firstPart.startsWith(`${name}=`)) {
      return firstPart;
    }
  }
  return '';
}

function cookieValue(pair: string): string {
  const idx = pair.indexOf('=');
  return idx >= 0 ? decodeURIComponent(pair.slice(idx + 1)) : '';
}

async function registerAndLogin(
  baseUrl: string,
  email: string,
): Promise<{ sessionPair: string; csrfPair: string; bearerToken: string; csrfValue: string }> {
  const reg = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email,
      password: 'CsrfDefense!42',
      displayName: 'CSRF Tester',
    }),
  });
  assert.equal(reg.status, 201);

  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'CsrfDefense!42' }),
  });
  assert.equal(login.status, 200);

  const sessionPair = extractCookiePair(login, SESSION_COOKIE_NAME);
  const csrfPair = extractCookiePair(login, CSRF_COOKIE_NAME);
  assert.ok(sessionPair, 'login must set session cookie');
  assert.ok(csrfPair, 'login response must mint the CSRF double-submit cookie');
  return {
    sessionPair,
    csrfPair,
    bearerToken: cookieValue(sessionPair),
    csrfValue: cookieValue(csrfPair),
  };
}

test('CSRF double-submit: cookie-authenticated unsafe requests require X-CSRF-Token; Bearer clients and GETs are exempt', async () => {
  const harness = await startTestApp();
  try {
    const creds = await registerAndLogin(harness.baseUrl, 'csrf@tvultra.test');

    const bothCookies = `${creds.sessionPair}; ${creds.csrfPair}`;

    // 1. Missing X-CSRF-Token while holding the CSRF cookie -> 403
    const noToken = await fetch(`${harness.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: bothCookies },
    });
    assert.equal(noToken.status, 403);
    const noTokenJson = (await noToken.json()) as { error: string };
    assert.equal(noTokenJson.error, 'CSRF_TOKEN_INVALID');

    // 2. Wrong token -> 403
    const wrongToken = await fetch(`${harness.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: bothCookies, 'X-CSRF-Token': 'attacker-forged-token' },
    });
    assert.equal(wrongToken.status, 403);

    // 3. Matching token -> 200
    const good = await fetch(`${harness.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: bothCookies, 'X-CSRF-Token': creds.csrfValue },
    });
    assert.equal(good.status, 200);

    // 4. GET requests never need the token
    const fresh = await registerAndLogin(harness.baseUrl, 'csrf2@tvultra.test');
    const me = await fetch(`${harness.baseUrl}/api/auth/me`, {
      headers: { Cookie: `${fresh.sessionPair}; ${fresh.csrfPair}` },
    });
    assert.equal(me.status, 200);

    // 5. Bearer API clients are exempt from CSRF entirely
    const bearerPost = await fetch(`${harness.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fresh.bearerToken}` },
    });
    assert.equal(bearerPost.status, 200);

    // 6. Legacy non-browser cookie clients (no CSRF cookie held) still work
    const legacyUser = await registerAndLogin(harness.baseUrl, 'csrf2b@tvultra.test');
    const legacy = await fetch(`${harness.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: legacyUser.sessionPair },
    });
    assert.equal(legacy.status, 200);
  } finally {
    await harness.close();
  }
});

test('CSRF strict Origin/Referer validation: cross-site state-changing requests are rejected with 403', async () => {
  const harness = await startTestApp();
  try {
    const creds = await registerAndLogin(harness.baseUrl, 'csrf-origin@tvultra.test');
    const bothCookies = `${creds.sessionPair}; ${creds.csrfPair}`;

    // Re-login (the previous cycle logged out) — reuse creds from this registration
    const login = await fetch(`${harness.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'csrf-origin@tvultra.test',
        password: 'CsrfDefense!42',
      }),
    });
    assert.equal(login.status, 200);
    const sessionPair = extractCookiePair(login, SESSION_COOKIE_NAME);
    const csrfPair = extractCookiePair(login, CSRF_COOKIE_NAME);
    const csrfValue = cookieValue(csrfPair);
    const cookies = `${sessionPair}; ${csrfPair}`;

    // 1. Attacker origin + even a valid token -> 403 (origin layer first)
    const crossOrigin = await fetch(`${harness.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: {
        Cookie: cookies,
        'X-CSRF-Token': csrfValue,
        Origin: 'https://evil-attacker.example',
      },
    });
    assert.equal(crossOrigin.status, 403);
    const crossJson = (await crossOrigin.json()) as { error: string };
    assert.equal(crossJson.error, 'CSRF_ORIGIN_REJECTED');

    // 2. Attacker Referer also rejected
    const crossReferer = await fetch(`${harness.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: {
        Cookie: cookies,
        'X-CSRF-Token': csrfValue,
        Referer: 'https://evil-attacker.example/attack.html',
      },
    });
    assert.equal(crossReferer.status, 403);
    assert.equal(
      ((await crossReferer.json()) as { error: string }).error,
      'CSRF_ORIGIN_REJECTED',
    );

    // 3. Same-origin Origin + valid token -> 200
    const sameOrigin = await fetch(`${harness.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: {
        Cookie: cookies,
        'X-CSRF-Token': csrfValue,
        Origin: harness.baseUrl,
      },
    });
    assert.equal(sameOrigin.status, 200);

    // 4. Allowlisted production origin + valid token -> 200
    const fresh = await registerAndLogin(harness.baseUrl, 'csrf3@tvultra.test');
    const allowed = await fetch(`${harness.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: {
        Cookie: `${fresh.sessionPair}; ${fresh.csrfPair}`,
        'X-CSRF-Token': fresh.csrfValue,
        Origin: 'https://terminal.tvultra.io',
      },
    });
    assert.equal(allowed.status, 200);

    // 5. No Origin/Referer at all (non-browser client) with token -> 200
    const plain = await registerAndLogin(harness.baseUrl, 'csrf4@tvultra.test');
    const noOrigin = await fetch(`${harness.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: {
        Cookie: `${plain.sessionPair}; ${plain.csrfPair}`,
        'X-CSRF-Token': plain.csrfValue,
      },
    });
    assert.equal(noOrigin.status, 200);
  } finally {
    await harness.close();
  }
});

test('CSRF cookie is SameSite=Strict, not HttpOnly, and login/register stay reachable without any token', async () => {
  const harness = await startTestApp();
  try {
    // login/register are exempt: no CSRF token needed to authenticate
    const reg = await fetch(`${harness.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'csrf5@tvultra.test',
        password: 'CsrfDefense!42',
        displayName: 'Exempt',
      }),
    });
    assert.equal(reg.status, 201);

    const setCookies =
      typeof reg.headers.getSetCookie === 'function'
        ? reg.headers.getSetCookie()
        : [reg.headers.get('set-cookie') ?? ''];
    const csrfCookieHeader = setCookies.find((c) => c.startsWith(`${CSRF_COOKIE_NAME}=`));
    assert.ok(csrfCookieHeader, 'register response must mint the CSRF cookie');
    assert.match(csrfCookieHeader, /SameSite=Strict/i);
    assert.doesNotMatch(csrfCookieHeader, /HttpOnly/i);
    assert.match(csrfCookieHeader, /Path=\//i);

    const login = await fetch(`${harness.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'csrf5@tvultra.test',
        password: 'CsrfDefense!42',
      }),
    });
    assert.equal(login.status, 200);
  } finally {
    await harness.close();
  }
});
