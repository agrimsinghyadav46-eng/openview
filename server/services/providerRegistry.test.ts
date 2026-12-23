import assert from 'node:assert/strict';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { createDb, runMigrations } from '../db/client.js';
import { providerConfigs } from '../db/schema.js';
import { isEncryptedEnvelope } from '../security/cryptoEnvelope.js';
import type { DnsLookupFn } from '../security/ssrf.js';
import { registerUser } from './authService.js';
import {
  clearProviderRuntimeKeyForUser,
  getActiveAgentProvider,
  getMaskedProvidersStatusForUser,
  getProviderRuntimeConfig,
  getProviderRuntimeConfigForUser,
  maskSecret,
  runWithUserProviderContext,
  scrubProviderSecrets,
  updateProviderConfigForUser,
  validateOpenCodeUrl,
} from './providerRegistry.js';

const publicDnsLookup: DnsLookupFn = async (hostname) => {
  if (hostname === 'rebind.evil.test') {
    return [{ address: '127.0.0.1', family: 4 }];
  }
  return [{ address: '93.184.216.34', family: 4 }];
};

test('validateOpenCodeUrl rejects insecure protocols, localhost, private IPs, and metadata endpoints', () => {
  const blocked = [
    '',
    'not-a-url',
    'http://opencode.example.com',
    'https://localhost:4096',
    'https://127.0.0.1:4096',
    'https://sub.localhost/api',
    'https://169.254.169.254/latest/meta-data',
    'https://metadata.google.internal/computeMetadata/v1',
    'https://10.0.0.5:4096',
    'https://172.16.0.10:4096',
    'https://192.168.1.25:4096',
    'https://[::1]:4096',
    'https://[::ffff:127.0.0.1]:4096',
    'https://0x7f000001',
    'https://2130706433',
    'https://user:pass@opencode.example.com',
    'https://intranet',
  ];

  for (const url of blocked) {
    const res = validateOpenCodeUrl(url);
    assert.equal(res.ok, false, `Expected URL to be blocked: ${url}`);
  }
});

test('validateOpenCodeUrl accepts public HTTPS URLs and strips trailing slashes', () => {
  const res = validateOpenCodeUrl('https://opencode.my-terminal.dev/v1///');
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.normalized, 'https://opencode.my-terminal.dev/v1');
    assert.equal(res.hostname, 'opencode.my-terminal.dev');
  }
});

test('providerRegistry stores AES-256-GCM encrypted per-user keys in Postgres with strict tenant isolation', async () => {
  const dbHandle = createDb({ memory: true });
  try {
    await runMigrations(dbHandle);
    const db = dbHandle.db;

    const userA = await registerUser(
      { email: 'alice@tvultra.test', password: 'StrongPassword!1', displayName: 'Alice' },
      db,
    );
    const userB = await registerUser(
      { email: 'bob@tvultra.test', password: 'StrongPassword!2', displayName: 'Bob' },
      db,
    );

    const fakeKeyA = 'sk-ant-test-secret-9876543210';
    const fakeKeyB = 'sk-proj-bob-isolated-1122334455';
    assert.equal(maskSecret(fakeKeyA), 'sk-a••••3210');
    assert.equal(maskSecret('short'), '••••••••');
    assert.equal(maskSecret(''), '');

    const updatedA = await updateProviderConfigForUser(
      userA.user.id,
      {
        provider: 'claude',
        apiKey: fakeKeyA,
        model: 'claude-sonnet-4-5',
        setActive: true,
      },
      { db, dnsLookup: publicDnsLookup },
    );
    assert.equal(updatedA.ok, true);
    if (!updatedA.ok) return;

    const statusA = await getMaskedProvidersStatusForUser(userA.user.id, db);
    assert.equal(statusA.activeProvider, 'claude');

    const serializedA = JSON.stringify(statusA);
    assert.equal(
      serializedA.includes(fakeKeyA),
      false,
      'Raw API key must never appear in masked status',
    );

    const claudeEntryA = statusA.providers.find((p) => p.id === 'claude');
    assert.ok(claudeEntryA);
    assert.equal(claudeEntryA.configured, true);
    assert.equal(claudeEntryA.source, 'runtime');
    assert.equal(claudeEntryA.keyPreview, 'sk-a••••3210');

    // Verify encrypted envelope at rest in PostgreSQL
    const rawDbRows = await db
      .select()
      .from(providerConfigs)
      .where(eq(providerConfigs.userId, userA.user.id));
    assert.equal(rawDbRows.length, 1);
    assert.equal(isEncryptedEnvelope(rawDbRows[0].encryptedSecret), true);
    assert.equal(
      JSON.stringify(rawDbRows[0]).includes(fakeKeyA),
      false,
      'Raw API key must NEVER appear anywhere in raw DB row',
    );

    // Verify User B cannot see User A's key or active provider
    const statusB = await getMaskedProvidersStatusForUser(userB.user.id, db);
    assert.equal(statusB.activeProvider, 'gemini');
    const claudeEntryB = statusB.providers.find((p) => p.id === 'claude');
    assert.ok(claudeEntryB);
    assert.notEqual(claudeEntryB.source, 'runtime');
    assert.notEqual(claudeEntryB.keyPreview, 'sk-a••••3210');

    // Configure OpenAI for User B and verify concurrent AsyncLocalStorage context isolation
    const updatedB = await updateProviderConfigForUser(
      userB.user.id,
      {
        provider: 'openai',
        apiKey: fakeKeyB,
        model: 'gpt-4.1',
        setActive: true,
      },
      { db, dnsLookup: publicDnsLookup },
    );
    assert.equal(updatedB.ok, true);

    const [ctxResA, ctxResB] = await Promise.all([
      runWithUserProviderContext(
        userA.user.id,
        async () => {
          await new Promise((r) => setTimeout(r, 10));
          const active = getActiveAgentProvider();
          const cfg = getProviderRuntimeConfig('claude');
          const scrubbed = scrubProviderSecrets(`Upstream failed with key ${fakeKeyA} in header`);
          return { active, apiKey: cfg.apiKey, scrubbed };
        },
        db,
      ),
      runWithUserProviderContext(
        userB.user.id,
        async () => {
          await new Promise((r) => setTimeout(r, 5));
          const active = getActiveAgentProvider();
          const cfg = getProviderRuntimeConfig('openai');
          const claudeCfg = getProviderRuntimeConfig('claude');
          return { active, apiKey: cfg.apiKey, claudeKey: claudeCfg.apiKey };
        },
        db,
      ),
    ]);

    assert.equal(ctxResA.active, 'claude');
    assert.equal(ctxResA.apiKey, fakeKeyA);
    assert.equal(ctxResA.scrubbed.includes(fakeKeyA), false);
    assert.equal(ctxResA.scrubbed.includes('[REDACTED]'), true);

    assert.equal(ctxResB.active, 'openai');
    assert.equal(ctxResB.apiKey, fakeKeyB);
    assert.notEqual(ctxResB.claudeKey, fakeKeyA);

    // SSRF guard blocks DNS rebinding and private OpenCode URLs on save
    const rebindRes = await updateProviderConfigForUser(
      userA.user.id,
      {
        provider: 'opencode',
        serverUrl: 'https://rebind.evil.test:4096',
      },
      { db, dnsLookup: publicDnsLookup },
    );
    assert.equal(rebindRes.ok, false);

    const validOc = await updateProviderConfigForUser(
      userA.user.id,
      {
        provider: 'opencode',
        serverUrl: 'https://opencode.my-terminal.dev/v1/',
        authMode: 'bearer',
        apiKey: 'oc-token-super-secret-value',
      },
      { db, dnsLookup: publicDnsLookup },
    );
    assert.equal(validOc.ok, true);
    const ocRuntime = await getProviderRuntimeConfigForUser(userA.user.id, 'opencode', db);
    assert.equal(ocRuntime.serverUrl, 'https://opencode.my-terminal.dev/v1');
    assert.equal(ocRuntime.apiKey, 'oc-token-super-secret-value');

    // Clear runtime key removes encrypted secret cleanly
    const cleared = await clearProviderRuntimeKeyForUser(userA.user.id, 'claude', db);
    const claudeAfterClear = cleared.providers.find((p) => p.id === 'claude');
    assert.ok(claudeAfterClear);
    assert.notEqual(claudeAfterClear.source, 'runtime');
  } finally {
    await dbHandle.close();
  }
});
