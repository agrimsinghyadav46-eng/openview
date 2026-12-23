import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CryptoConfigError,
  CryptoDecryptError,
  assertEncryptionReady,
  decryptJson,
  decryptSecret,
  encryptJson,
  encryptSecret,
  generateSessionToken,
  hashPassword,
  hashSessionToken,
  isEncryptedEnvelope,
  maskSecret,
  redactSecretsForLogs,
  resetDevMasterKeyCache,
  verifyPassword,
  verifySessionTokenHash,
} from './cryptoEnvelope.js';
import {
  SsrfBlockedError,
  assertPublicHttpsUrl,
  checkPublicHttpsUrl,
  isPrivateOrReservedIp,
  validatePublicHttpsUrl,
} from './ssrf.js';

const TEST_MASTER_KEY_A = crypto.randomBytes(32).toString('hex');
const TEST_MASTER_KEY_B = crypto.randomBytes(32).toString('hex');

test('cryptoEnvelope encrypts and decrypts secrets with fresh random DEK and IV per call', () => {
  const plaintext = 'sk-live-super-secret-trading-api-key-99112233';
  const env1 = encryptSecret(plaintext, { masterKey: TEST_MASTER_KEY_A });
  const env2 = encryptSecret(plaintext, { masterKey: TEST_MASTER_KEY_A });

  assert.equal(isEncryptedEnvelope(env1), true);
  assert.equal(env1.v, 1);
  assert.equal(env1.alg, 'aes-256-gcm');
  assert.equal(env1.keyId, env2.keyId);

  // Fresh random DEK and IV every time -> no ciphertext/wrappedDek reuse
  assert.notEqual(env1.wrappedDek, env2.wrappedDek);
  assert.notEqual(env1.wrappedDekIv, env2.wrappedDekIv);
  assert.notEqual(env1.iv, env2.iv);
  assert.notEqual(env1.ciphertext, env2.ciphertext);

  assert.equal(decryptSecret(env1, { masterKey: TEST_MASTER_KEY_A }), plaintext);
  assert.equal(decryptSecret(env2, { masterKey: TEST_MASTER_KEY_A }), plaintext);
});

test('cryptoEnvelope enforces AAD binding, tamper detection, and key mismatch failure', () => {
  const secretObj = { apiKey: 'alpaca-key-1234', apiSecret: 'alpaca-sec-5678' };
  const aad = 'user-42:alpaca';
  const envelope = encryptJson(secretObj, { masterKey: TEST_MASTER_KEY_A, aad });

  assert.deepEqual(
    decryptJson<typeof secretObj>(envelope, { masterKey: TEST_MASTER_KEY_A, aad }),
    secretObj,
  );

  // Missing or mismatched AAD must fail
  assert.throws(
    () => decryptSecret(envelope, { masterKey: TEST_MASTER_KEY_A }),
    CryptoDecryptError,
  );
  assert.throws(
    () => decryptSecret(envelope, { masterKey: TEST_MASTER_KEY_A, aad: 'user-99:alpaca' }),
    CryptoDecryptError,
  );

  // Wrong KEK must fail
  assert.throws(
    () => decryptSecret(envelope, { masterKey: TEST_MASTER_KEY_B, aad }),
    CryptoDecryptError,
  );

  // Tampering any field must fail authentication
  const tamperFields: Array<keyof typeof envelope> = [
    'ciphertext',
    'tag',
    'iv',
    'wrappedDek',
    'wrappedDekTag',
    'wrappedDekIv',
  ];
  for (const field of tamperFields) {
    const mutated = { ...envelope };
    const buf = Buffer.from(mutated[field] as string, 'base64');
    buf[0] ^= 0xff;
    (mutated as Record<string, unknown>)[field] = buf.toString('base64');
    assert.throws(
      () => decryptSecret(mutated, { masterKey: TEST_MASTER_KEY_A, aad }),
      CryptoDecryptError,
      `Tampering ${field} should fail GCM verification`,
    );
  }
});

test('cryptoEnvelope fails closed in NODE_ENV=production if MASTER_ENCRYPTION_KEY is missing or weak', () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevKey = process.env.MASTER_ENCRYPTION_KEY;

  try {
    process.env.NODE_ENV = 'production';
    delete process.env.MASTER_ENCRYPTION_KEY;
    assert.throws(() => assertEncryptionReady(), CryptoConfigError);
    assert.throws(() => encryptSecret('hello'), CryptoConfigError);

    const weakKeys = [
      '',
      'short-key',
      'changeme-this-is-a-long-placeholder-value-123456',
      '0000000000000000000000000000000000000000000000000000000000000000',
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    ];
    for (const weak of weakKeys) {
      process.env.MASTER_ENCRYPTION_KEY = weak;
      assert.throws(
        () => assertEncryptionReady(),
        CryptoConfigError,
        `Weak key should be rejected: ${weak}`,
      );
    }

    process.env.MASTER_ENCRYPTION_KEY = TEST_MASTER_KEY_A;
    const ready = assertEncryptionReady();
    assert.match(ready.keyId, /^kek-[0-9a-f]{12}$/);
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevKey === undefined) delete process.env.MASTER_ENCRYPTION_KEY;
    else process.env.MASTER_ENCRYPTION_KEY = prevKey;
    resetDevMasterKeyCache();
  }
});

test('cryptoEnvelope auto-persists and reloads dev master key outside production', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-ultra-key-'));
  const devKeyPath = path.join(tmpDir, '.dev-master.key');
  const prevNodeEnv = process.env.NODE_ENV;
  const prevKey = process.env.MASTER_ENCRYPTION_KEY;

  try {
    process.env.NODE_ENV = 'test';
    delete process.env.MASTER_ENCRYPTION_KEY;
    resetDevMasterKeyCache();

    const env = encryptSecret('dev-api-key-value', { devKeyPath });
    assert.equal(fs.existsSync(devKeyPath), true);

    // Clear in-memory cache and decrypt from persisted disk key
    resetDevMasterKeyCache();
    const decrypted = decryptSecret(env, { devKeyPath });
    assert.equal(decrypted, 'dev-api-key-value');
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevKey === undefined) delete process.env.MASTER_ENCRYPTION_KEY;
    else process.env.MASTER_ENCRYPTION_KEY = prevKey;
    resetDevMasterKeyCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('maskSecret and redactSecretsForLogs sanitize secrets while keeping safe telemetry', () => {
  assert.equal(maskSecret(''), '');
  assert.equal(maskSecret(null), '');
  assert.equal(maskSecret('short'), '••••••••');
  assert.equal(maskSecret('sk-ant-test-secret-9876543210'), 'sk-a••••3210');

  const envelope = encryptSecret('top-secret', { masterKey: TEST_MASTER_KEY_A });
  const rawSecret = 'custom-broker-secret-value-8821';
  const payload: Record<string, unknown> = {
    userId: 'u_1',
    maskedKey: 'sk-a••••3210',
    dailyTokenQuota: 50000,
    tokensUsed: 1200,
    idempotencyKey: 'ord-abc-123',
    password: 'MySuperPassword!123',
    nested: {
      apiKey: 'sk-proj-abcdefghijklmnopqrstuvwxyz1234',
      authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.secret.sig',
      databaseUrl: 'postgresql://admin:hunter2@db.internal:5432/prod',
      encryptedSecret: envelope,
      note: `Upstream call failed with Bearer tok_9876543210abcdef and ${rawSecret}`,
    },
    err: new Error(`Auth failed for https://svc:topsecret@api.example.com (${rawSecret})`),
  };
  payload.self = payload; // circular reference

  const redacted = redactSecretsForLogs(payload, [rawSecret]);
  const serialized = JSON.stringify(redacted);

  assert.equal(serialized.includes('MySuperPassword!123'), false);
  assert.equal(serialized.includes('sk-proj-abcdefghijklmnopqrstuvwxyz1234'), false);
  assert.equal(serialized.includes('eyJhbGciOiJIUzI1NiJ9'), false);
  assert.equal(serialized.includes('hunter2'), false);
  assert.equal(serialized.includes('topsecret'), false);
  assert.equal(serialized.includes(rawSecret), false);
  assert.equal(serialized.includes(envelope.ciphertext), false);
  assert.equal(serialized.includes(envelope.wrappedDek), false);

  // Safe telemetry preserved
  assert.equal(redacted.maskedKey, 'sk-a••••3210');
  assert.equal(redacted.dailyTokenQuota, 50000);
  assert.equal(redacted.tokensUsed, 1200);
  assert.equal(redacted.idempotencyKey, 'ord-abc-123');
  assert.equal(redacted.self, '[Circular]');
});

test('hashPassword / verifyPassword (scrypt) and session token helpers work safely', async () => {
  const h1 = await hashPassword('CorrectHorseBatteryStaple!99');
  const h2 = await hashPassword('CorrectHorseBatteryStaple!99');

  assert.match(h1, /^scrypt\$N=16384,r=8,p=1\$/);
  assert.notEqual(h1, h2, 'Random salt must produce distinct hashes');

  assert.equal(await verifyPassword('CorrectHorseBatteryStaple!99', h1), true);
  assert.equal(await verifyPassword('WrongPassword', h1), false);
  assert.equal(await verifyPassword('', h1), false);
  assert.equal(await verifyPassword('anything', 'malformed-hash'), false);
  assert.equal(await verifyPassword('anything', 'scrypt$N=99999999,r=8,p=1$aaaa$bbbb'), false);

  const tok1 = generateSessionToken();
  const tok2 = generateSessionToken();
  assert.notEqual(tok1, tok2);
  assert.ok(tok1.length >= 43);

  const digest = hashSessionToken(tok1);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(verifySessionTokenHash(tok1, digest), true);
  assert.equal(verifySessionTokenHash(tok2, digest), false);
});

test('validatePublicHttpsUrl and isPrivateOrReservedIp block SSRF vectors', () => {
  const blockedUrls = [
    '',
    'not-a-url',
    'http://api.openai.com/v1',
    'ftp://files.example.com/data',
    'file:///etc/passwd',
    'https://user:pass@api.openai.com/v1',
    'https://tokenonly@api.openai.com/v1',
    'https://localhost/api',
    'https://localhost./api',
    'https://sub.localhost/api',
    'https://service.local/api',
    'https://db.internal/api',
    'https://metadata.google.internal/computeMetadata/v1',
    'https://metadata.goog/computeMetadata/v1',
    'https://127.0.0.1:4096',
    'https://127.255.255.254',
    'https://0.0.0.0',
    'https://10.0.0.5',
    'https://172.16.0.1',
    'https://172.31.255.254',
    'https://192.168.1.10',
    'https://169.254.169.254/latest/meta-data',
    'https://100.64.0.1',
    'https://100.127.255.254',
    'https://224.0.0.1',
    'https://[::1]:4096',
    'https://[0:0:0:0:0:0:0:1]/',
    'https://[::ffff:127.0.0.1]/',
    'https://[::ffff:10.0.0.1]/',
    'https://[::ffff:169.254.169.254]/',
    'https://[fc00::1]/',
    'https://[fd12:3456::1]/',
    'https://[fe80::1]/',
    'https://[2001:db8::1]/',
    'https://[64:ff9b::127.0.0.1]/',
    'https://2130706433',
    'https://0x7f000001',
    'https://0177.0.0.1',
    'https://intranet',
    'https://api.example.com/bad\npath',
  ];

  for (const url of blockedUrls) {
    const res = validatePublicHttpsUrl(url);
    assert.equal(res.ok, false, `Expected URL to be blocked: ${url}`);
  }

  // Extra direct IP checks including zone IDs and 6to4 embedding private IPv4
  assert.equal(isPrivateOrReservedIp('fe80::1%eth0'), true);
  assert.equal(isPrivateOrReservedIp('2002:0a00:0001::1'), true);
  assert.equal(isPrivateOrReservedIp('1.1.1.1'), false);
  assert.equal(isPrivateOrReservedIp('8.8.8.8'), false);
  assert.equal(isPrivateOrReservedIp('2606:4700:4700::1111'), false);

  // Valid public HTTPS URLs
  const ok1 = validatePublicHttpsUrl('https://api.openai.com/v1///?foo=1');
  assert.equal(ok1.ok, true);
  if (ok1.ok) {
    assert.equal(ok1.normalized, 'https://api.openai.com/v1?foo=1');
    assert.equal(ok1.hostname, 'api.openai.com');
  }

  const ok2 = validatePublicHttpsUrl('https://1.1.1.1/dns-query');
  assert.equal(ok2.ok, true);

  const ok3 = validatePublicHttpsUrl('https://[2606:4700:4700::1111]/');
  assert.equal(ok3.ok, true);
});

test('assertPublicHttpsUrl enforces DNS lookup against private/dual-homed resolutions', async () => {
  // Public DNS resolution succeeds
  const verified = await assertPublicHttpsUrl('https://api.example.com/v1/', {
    lookup: async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ],
  });
  assert.equal(verified.normalized, 'https://api.example.com/v1');
  assert.deepEqual(verified.resolvedAddresses, [
    '93.184.216.34',
    '2606:2800:220:1:248:1893:25c8:1946',
  ]);

  // Dual-homed response containing one public + one RFC1918 IP must be rejected
  await assert.rejects(
    () =>
      assertPublicHttpsUrl('https://rebind.example.com/hook', {
        lookup: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '10.0.0.42', family: 4 },
        ],
      }),
    (err: unknown) => err instanceof SsrfBlockedError && err.code === 'DNS_PRIVATE_IP',
  );

  // Resolution to cloud metadata IP must be rejected
  await assert.rejects(
    () =>
      assertPublicHttpsUrl('https://evil.example.com/', {
        lookup: async () => [{ address: '169.254.169.254', family: 4 }],
      }),
    (err: unknown) => err instanceof SsrfBlockedError && err.code === 'DNS_PRIVATE_IP',
  );

  // DNS failure must fail closed
  const failed = await checkPublicHttpsUrl('https://nonexistent.invalid/', {
    lookup: async () => {
      throw new Error('ENOTFOUND');
    },
  });
  assert.equal(failed.ok, false);
  if (!failed.ok) {
    assert.equal(failed.code, 'DNS_RESOLUTION_FAILED');
  }
});
