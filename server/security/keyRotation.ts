import { eq, isNotNull } from 'drizzle-orm';
import type { AppDb } from '../db/client.js';
import { providerConfigs } from '../db/schema.js';
import {
  deriveKekFromMaterial,
  isEncryptedEnvelope,
  rewrapEnvelope,
  type KmsKeyProvider,
} from './cryptoEnvelope.js';

export interface RotationReport {
  activeVersion: string;
  scanned: number;
  rewrapped: number;
  alreadyCurrent: number;
  failed: Array<{ id: string; reason: string }>;
  dryRun: boolean;
}

/**
 * Re-wraps the DEK of every provider_configs envelope under the provider's active master key.
 * Only wrapped-DEK fields change; ciphertext stays as is and no plaintext is ever produced.
 * Idempotent: rows already on the active key are skipped, so a re-run after a crash resumes.
 */
export async function rotateMasterKey(
  db: AppDb,
  provider: KmsKeyProvider,
  opts: { dryRun?: boolean } = {},
): Promise<RotationReport> {
  const activeVersion = await provider.activeVersion();
  const versions = await provider.listVersions();

  const keys = new Map<string, { kek: Buffer; keyId: string; keyVersion: string }>();
  for (const version of versions) {
    const material = await provider.getMasterKeyMaterial(version);
    const derived = deriveKekFromMaterial(material);
    material.fill(0);
    keys.set(derived.keyId, { ...derived, keyVersion: version });
  }
  const target = [...keys.values()].find((k) => k.keyVersion === activeVersion)!;

  const report: RotationReport = {
    activeVersion,
    scanned: 0,
    rewrapped: 0,
    alreadyCurrent: 0,
    failed: [],
    dryRun: Boolean(opts.dryRun),
  };

  try {
    const rows = await db
      .select({ id: providerConfigs.id, encryptedSecret: providerConfigs.encryptedSecret })
      .from(providerConfigs)
      .where(isNotNull(providerConfigs.encryptedSecret));

    for (const row of rows) {
      report.scanned += 1;
      const envelope = row.encryptedSecret;
      if (!isEncryptedEnvelope(envelope)) {
        report.failed.push({ id: row.id, reason: 'not an encrypted envelope' });
        continue;
      }
      if (envelope.keyId === target.keyId) {
        report.alreadyCurrent += 1;
        continue;
      }
      const source = keys.get(envelope.keyId);
      if (!source) {
        report.failed.push({ id: row.id, reason: `no configured key matches ${envelope.keyId}` });
        continue;
      }
      try {
        const next = rewrapEnvelope(envelope, source, target);
        if (!report.dryRun) {
          await db
            .update(providerConfigs)
            .set({ encryptedSecret: next })
            .where(eq(providerConfigs.id, row.id));
        }
        report.rewrapped += 1;
      } catch (err) {
        report.failed.push({ id: row.id, reason: err instanceof Error ? err.message : 'rewrap failed' });
      }
    }
  } finally {
    for (const k of keys.values()) k.kek.fill(0);
  }
  return report;
}
