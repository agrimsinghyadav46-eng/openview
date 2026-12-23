/**
 * Re-wraps stored DEKs under the active master key.
 *
 *   1. Add the new key as MASTER_ENCRYPTION_KEY_V<n> (keep the old ones).
 *   2. Set ACTIVE_KEY_VERSION=V<n> and run:  npx tsx scripts/rotate-master-key.ts [--dry-run]
 *   3. When the report shows failed=0, deploy, then retire the old key.
 *
 * Safe to re-run. Plaintext secrets are never decrypted or printed.
 */
import 'dotenv/config';
import { closeDb, getDbHandle } from '../server/db/client.js';
import { EnvKeyProvider } from '../server/security/cryptoEnvelope.js';
import { rotateMasterKey } from '../server/security/keyRotation.js';

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');
  const handle = getDbHandle();
  try {
    const report = await rotateMasterKey(handle.db, new EnvKeyProvider(), { dryRun });
    console.log(JSON.stringify(report, null, 2));
    if (report.failed.length > 0) process.exitCode = 1;
  } finally {
    await closeDb(handle);
  }
}

main().catch((err) => {
  console.error('Key rotation failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
