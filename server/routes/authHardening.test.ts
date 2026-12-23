import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../app.js';
import { createCacheBus } from '../cache/redisBus.js';
import { createDb, runMigrations } from '../db/client.js';
import { sessions } from '../db/schema.js';
import { SESSION_COOKIE_NAME } from '../middleware/auth.js';
import { validatePasswordStrength } from '../security/passwordPolicy.js';
import {
  lockoutSecondsForFailures,
  setAuthTokenNotifier,
  type AuthTokenNotification,
} from '../services/authService.js';

async function startApp() {
  const dbHandle = createDb({ memory: true });
  await runMigrations(dbHandle);
  const cacheBus = createCacheBus({ mode: 'memory', sweepIntervalMs: 0 });
  const app = createApp({
    dbHandle,
    cacheBus,
    isProduction: false,
    corsOrigins: ['https://terminal.tvultra.io'],
    enableLogging: false,
    apiRateLimit: { max: 5000, windowSeconds: 60 },
    authRateLimit: { max: 500, windowSeconds: 60 },
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    dbHandle,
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

function post(baseUrl: string, path: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

function cookieToken(res: Response): string {
  const raw = res.headers.getSetCookie?.() ?? [];
  for (const h of raw) {
    const first = h.split(';')[0] ?? '';
    if (first.startsWith(`${SESSION_COOKIE_NAME}=`)) {
      return decodeURIComponent(first.slice(SESSION_COOKIE_NAME.length + 1));
    }
  }
  return '';
}

async function register(baseUrl: string, email: string, password = 'Zebra!Quartz-4471') {
  const res = await post(baseUrl, '/api/auth/register', { email, password, displayName: 'T' });
  assert.equal(res.status, 201);
  return cookieToken(res);
}

async function isAuthed(baseUrl: string, token: string): Promise<boolean> {
  const res = await fetch(`${baseUrl}/api/auth/me`, { headers: { Authorization: `Bearer ${token}` } });
  return ((await res.json()) as { authenticated: boolean }).authenticated;
}

test('lockout schedule is exponential and capped', () => {
  assert.equal(lockoutSecondsForFailures(1), 0);
  assert.equal(lockoutSecondsForFailures(3), 0);
  assert.equal(lockoutSecondsForFailures(4), 15);
  assert.equal(lockoutSecondsForFailures(5), 30);
  assert.equal(lockoutSecondsForFailures(6), 60);
  assert.equal(lockoutSecondsForFailures(40), 900);
});

test('password policy rejects weak passwords and accepts strong ones', () => {
  assert.ok(validatePasswordStrength('short1A!'));
  assert.ok(validatePasswordStrength('alllowercaseletters'));
  assert.ok(validatePasswordStrength('Password123'));
  assert.ok(validatePasswordStrength('aaaaaaaaaaAA11'));
  assert.equal(validatePasswordStrength('Zebra!Quartz-4471'), null);
});

test('login lockout: progressive per (email, IP), blocks even the right password', async () => {
  const app = await startApp();
  try {
    await register(app.baseUrl, 'lock@tvultra.test');
    await register(app.baseUrl, 'other@tvultra.test');
    for (let i = 0; i < 3; i++) {
      const res = await post(app.baseUrl, '/api/auth/login', { email: 'lock@tvultra.test', password: 'Wrong-Pass-1' });
      assert.equal(res.status, 401);
    }
    const fourth = await post(app.baseUrl, '/api/auth/login', { email: 'lock@tvultra.test', password: 'Wrong-Pass-1' });
    assert.equal(fourth.status, 401);
    const locked = await post(app.baseUrl, '/api/auth/login', { email: 'lock@tvultra.test', password: 'Zebra!Quartz-4471' });
    assert.equal(locked.status, 429);
    assert.equal(((await locked.json()) as { error: string }).error, 'ACCOUNT_LOCKED');
    assert.ok(Number(locked.headers.get('retry-after')) > 0);

    const unaffected = await post(app.baseUrl, '/api/auth/login', { email: 'other@tvultra.test', password: 'Zebra!Quartz-4471' });
    assert.equal(unaffected.status, 200);
  } finally {
    await app.close();
  }
});

test('login rotates the presented session; sliding and absolute expiry are enforced', async () => {
  const app = await startApp();
  try {
    const first = await register(app.baseUrl, 'rotate@tvultra.test');
    const login = await post(
      app.baseUrl,
      '/api/auth/login',
      { email: 'rotate@tvultra.test', password: 'Zebra!Quartz-4471' },
      { Authorization: `Bearer ${first}` },
    );
    assert.equal(login.status, 200);
    const second = cookieToken(login);
    assert.notEqual(second, first);
    assert.equal(await isAuthed(app.baseUrl, first), false);
    assert.equal(await isAuthed(app.baseUrl, second), true);

    // Sliding: an idle session (last seen long ago) gets pushed forward on use.
    const db = app.dbHandle.db;
    const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
    const soon = new Date(Date.now() + 60 * 60 * 1000);
    await db.update(sessions).set({ lastSeenAt: old, expiresAt: soon });
    assert.equal(await isAuthed(app.baseUrl, second), true);
    const rows = await db.select().from(sessions);
    const live = rows.find((r) => !r.revokedAt && r.lastSeenAt.getTime() > old.getTime());
    assert.ok(live && live.expiresAt.getTime() > soon.getTime());

    // Absolute: past the hard cap, sliding no longer keeps it alive.
    await db.update(sessions).set({ absoluteExpiresAt: new Date(Date.now() - 1000) });
    assert.equal(await isAuthed(app.baseUrl, second), false);
  } finally {
    await app.close();
  }
});

test('password change rotates sessions; reset and email verify use single-use tokens', async () => {
  const app = await startApp();
  const sent: AuthTokenNotification[] = [];
  setAuthTokenNotifier((n) => {
    sent.push(n);
  });
  try {
    const oldToken = await register(app.baseUrl, 'pw@tvultra.test');
    const auth = { Authorization: `Bearer ${oldToken}` };

    // weak registration is refused
    const weak = await post(app.baseUrl, '/api/auth/register', {
      email: 'weak@tvultra.test',
      password: 'Password123',
      displayName: 'W',
    });
    assert.equal(weak.status, 400);

    const wrongCurrent = await post(app.baseUrl, '/api/auth/password/change', { currentPassword: 'Nope-Nope-12', newPassword: 'Fresh!Walrus-9921' }, auth);
    assert.equal(wrongCurrent.status, 401);
    const weakNew = await post(app.baseUrl, '/api/auth/password/change', { currentPassword: 'Zebra!Quartz-4471', newPassword: 'alllowercase12' }, auth);
    assert.equal(weakNew.status, 400);

    const changed = await post(app.baseUrl, '/api/auth/password/change', { currentPassword: 'Zebra!Quartz-4471', newPassword: 'Fresh!Walrus-9921' }, auth);
    assert.equal(changed.status, 200);
    const rotated = ((await changed.json()) as { sessionToken?: string }).sessionToken;
    assert.ok(rotated, 'Bearer clients receive the rotated token');
    assert.equal(await isAuthed(app.baseUrl, oldToken), false);
    assert.equal(await isAuthed(app.baseUrl, rotated!), true);

    // email verification
    const reqVerify = await post(app.baseUrl, '/api/auth/email/verify/request', {}, { Authorization: `Bearer ${rotated}` });
    assert.equal(reqVerify.status, 202);
    const verifyMail = sent.find((n) => n.kind === 'email_verify');
    assert.ok(verifyMail);
    assert.equal((await post(app.baseUrl, '/api/auth/email/verify/confirm', { token: verifyMail!.token })).status, 200);
    assert.equal((await post(app.baseUrl, '/api/auth/email/verify/confirm', { token: verifyMail!.token })).status, 400);

    // password reset: unknown email gives the same 202, no token
    assert.equal((await post(app.baseUrl, '/api/auth/password/forgot', { email: 'ghost@tvultra.test' })).status, 202);
    assert.equal(sent.filter((n) => n.kind === 'password_reset').length, 0);
    assert.equal((await post(app.baseUrl, '/api/auth/password/forgot', { email: 'pw@tvultra.test' })).status, 202);
    const resetMail = sent.find((n) => n.kind === 'password_reset');
    assert.ok(resetMail);

    const weakReset = await post(app.baseUrl, '/api/auth/password/reset', { token: resetMail!.token, newPassword: 'alllowercase12' });
    assert.equal(weakReset.status, 400); // does not burn the token
    const reset = await post(app.baseUrl, '/api/auth/password/reset', { token: resetMail!.token, newPassword: 'Reset!Falcon-5530' });
    assert.equal(reset.status, 200);
    assert.equal((await post(app.baseUrl, '/api/auth/password/reset', { token: resetMail!.token, newPassword: 'Reset!Falcon-5531' })).status, 400);
    assert.equal(await isAuthed(app.baseUrl, rotated!), false);
    const relogin = await post(app.baseUrl, '/api/auth/login', { email: 'pw@tvultra.test', password: 'Reset!Falcon-5530' });
    assert.equal(relogin.status, 200);
  } finally {
    setAuthTokenNotifier(null);
    await app.close();
  }
});
