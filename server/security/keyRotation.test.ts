import assert from 'node:assert/strict';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { createDb, runMigrations } from '../db/client.js';
import { providerConfigs, users } from '../db/schema.js';
import {
  CryptoConfigError,
  EnvKeyProvider,
  decryptSecret,
  encryptSecret,
  type EncryptedEnvelope,
} from './cryptoEnvelope.js';
import { rotateMasterKey } from './keyRotation.js';

const KEY_V1 = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
const KEY_V2 = '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0';
const ENV_NAMES = ['MASTER_ENCRYPTION_KEY', 'MASTER_ENCRYPTION_KEY_V1', 'MASTER_ENCRYPTION_KEY_V2', 'ACTIVE_KEY_VERSION'];

function withEnv(values: Record<string, string | undefined>, fn: () => Promise<void> | void) {
  const saved = Object.fromEntries(ENV_NAMES.map((n) => [n, process.env[n]]));
  for (const n of ENV_NAMES) delete process.env[n];
  Object.assign(process.env, values);
  const restore = () => {
    for (const n of ENV_NAMES) {
      if (saved[n] === undefined) delete process.env[n];
      else process.env[n] = saved[n];
    }
  };
  return Promise.resolve(fn()).finally(restore);
}

test('versioned keys: new data uses ACTIVE_KEY_VERSION, old data stays readable', async () => {
  let oldEnv!: EncryptedEnvelope;
  await withEnv({ MASTER_ENCRYPTION_KEY_V1: KEY_V1, ACTIVE_KEY_VERSION: 'V1' }, () => {
    oldEnv = encryptSecret('secret-one');
    assert.equal(oldEnv.keyVersion, 'V1');
  });
  await withEnv({ MASTER_ENCRYPTION_KEY_V1: KEY_V1, MASTER_ENCRYPTION_KEY_V2: KEY_V2, ACTIVE_KEY_VERSION: '2' }, () => {
    const fresh = encryptSecret('secret-two');
    assert.equal(fresh.keyVersion, 'V2');
    assert.notEqual(fresh.keyId, oldEnv.keyId);
    assert.equal(decryptSecret(oldEnv), 'secret-one');
    assert.equal(decryptSecret(fresh), 'secret-two');
  });
  await withEnv({ MASTER_ENCRYPTION_KEY_V1: KEY_V1, ACTIVE_KEY_VERSION: 'V9' }, () => {
    assert.throws(() => encryptSecret('x'), CryptoConfigError);
  });
});

test('legacy MASTER_ENCRYPTION_KEY envelopes (no keyVersion) still decrypt after adding V2', async () => {
  let legacy!: EncryptedEnvelope;
  await withEnv({ MASTER_ENCRYPTION_KEY: KEY_V1 }, () => {
    legacy = encryptSecret('legacy-secret');
    assert.equal(legacy.keyVersion, 'legacy');
    delete (legacy as { keyVersion?: string }).keyVersion;
  });
  await withEnv({ MASTER_ENCRYPTION_KEY: KEY_V1, MASTER_ENCRYPTION_KEY_V2: KEY_V2 }, () => {
    assert.equal(decryptSecret(legacy), 'legacy-secret');
    assert.equal(encryptSecret('n').keyVersion, 'V2');
  });
});

test('rotate-master-key re-wraps DEKs without touching ciphertext, and is idempotent', async () => {
  const handle = createDb({ memory: true });
  try {
    await runMigrations(handle);
    const { db } = handle;
    const [user] = await db
      .insert(users)
      .values({ email: 'rot@tvultra.test', displayName: 'R', passwordHash: 'x' })
      .returning();

    let before!: EncryptedEnvelope;
    await withEnv({ MASTER_ENCRYPTION_KEY_V1: KEY_V1, ACTIVE_KEY_VERSION: 'V1' }, async () => {
      before = encryptSecret('sk-live-rotation-target', { aad: `${user.id}:claude` });
      await db.insert(providerConfigs).values({
        userId: user.id,
        providerId: 'claude',
        category: 'ai',
        encryptedSecret: before,
      });
    });

    await withEnv({ MASTER_ENCRYPTION_KEY_V1: KEY_V1, MASTER_ENCRYPTION_KEY_V2: KEY_V2, ACTIVE_KEY_VERSION: 'V2' }, async () => {
      const provider = new EnvKeyProvider();

      const dry = await rotateMasterKey(db, provider, { dryRun: true });
      assert.equal(dry.rewrapped, 1);
      const [untouched] = await db.select().from(providerConfigs).where(eq(providerConfigs.userId, user.id));
      assert.equal(untouched.encryptedSecret?.keyId, before.keyId);

      const first = await rotateMasterKey(db, provider);
      assert.deepEqual([first.scanned, first.rewrapped, first.failed.length], [1, 1, 0]);
      const [row] = await db.select().from(providerConfigs).where(eq(providerConfigs.userId, user.id));
      const after = row.encryptedSecret!;
      assert.equal(after.keyVersion, 'V2');
      assert.notEqual(after.keyId, before.keyId);
      assert.equal(after.ciphertext, before.ciphertext);
      assert.equal(after.iv, before.iv);
      assert.equal(decryptSecret(after, { aad: `${user.id}:claude` }), 'sk-live-rotation-target');

      const second = await rotateMasterKey(db, provider);
      assert.deepEqual([second.rewrapped, second.alreadyCurrent], [0, 1]);
    });

    // After retiring V1 the rotated row still decrypts with V2 alone.
    await withEnv({ MASTER_ENCRYPTION_KEY_V2: KEY_V2 }, () => {
      return db.select().from(providerConfigs).then((rows) => {
        assert.equal(decryptSecret(rows[0].encryptedSecret!, { aad: `${user.id}:claude` }), 'sk-live-rotation-target');
      });
    });

    // An envelope no configured key can open is reported, never written.
    await withEnv({ MASTER_ENCRYPTION_KEY_V2: KEY_V2 }, async () => {
      await db.update(providerConfigs).set({ encryptedSecret: { ...before } });
      const report = await rotateMasterKey(db, new EnvKeyProvider());
      assert.equal(report.failed.length, 1);
      assert.equal(report.rewrapped, 0);
    });
  } finally {
    await handle.close();
  }
});
