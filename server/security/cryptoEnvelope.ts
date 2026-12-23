import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface EncryptedEnvelope {
  v: 1;
  alg: 'aes-256-gcm';
  keyId: string;
  /** Master-key version label (e.g. "V2") that wrapped the DEK; absent on pre-versioning envelopes. */
  keyVersion?: string;
  wrappedDekIv: string;
  wrappedDekTag: string;
  wrappedDek: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

export interface CryptoEnvelopeOptions {
  /** Override master encryption key (primarily for tests or key rotation). */
  masterKey?: string | Buffer;
  /** Override dev master key file path (defaults to ./data/.dev-master.key). */
  devKeyPath?: string;
  /** Optional Additional Authenticated Data bound to the ciphertext (e.g., tenantId:providerId). */
  aad?: string;
}

export class CryptoConfigError extends Error {
  readonly code = 'CRYPTO_CONFIG_ERROR';

  constructor(message: string) {
    super(message);
    this.name = 'CryptoConfigError';
  }
}

export class CryptoDecryptError extends Error {
  readonly code = 'CRYPTO_DECRYPT_ERROR';

  constructor(message: string) {
    super(message);
    this.name = 'CryptoDecryptError';
  }
}

const AES_ALGO = 'aes-256-gcm';
const IV_BYTES = 12;
const DEK_BYTES = 32;
const AUTH_TAG_BYTES = 16;
const HKDF_SALT = Buffer.from('tv-ultra:envelope-kek-salt:v1', 'utf8');
const HKDF_INFO = Buffer.from('tv-ultra:envelope-kek:v1', 'utf8');

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_SALT_BYTES = 16;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

const WEAK_KEY_PATTERNS = [
  /^changeme/i,
  /^replace[_-]?me/i,
  /^your[_-]?master/i,
  /^my[_-]?master/i,
  /^example/i,
  /^default/i,
  /^secret/i,
  /^password/i,
  /^test[_-]?key/i,
  /^0+$/,
  /^f+$/i,
];

let cachedDevKey: { path: string; raw: Buffer } | null = null;

function parseAndValidateMasterKey(rawInput: string | Buffer): Buffer {
  if (Buffer.isBuffer(rawInput)) {
    if (rawInput.length < 32) {
      throw new CryptoConfigError('MASTER_ENCRYPTION_KEY buffer must be at least 32 bytes.');
    }
    const uniqueBytes = new Set(rawInput);
    if (uniqueBytes.size < 8) {
      throw new CryptoConfigError('MASTER_ENCRYPTION_KEY has insufficient entropy.');
    }
    return rawInput;
  }

  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new CryptoConfigError('MASTER_ENCRYPTION_KEY is empty.');
  }

  for (const pattern of WEAK_KEY_PATTERNS) {
    if (pattern.test(trimmed)) {
      throw new CryptoConfigError(
        'MASTER_ENCRYPTION_KEY appears to be a placeholder or weak value. Provide a cryptographically random 32+ byte key.',
      );
    }
  }

  // 64+ char hex string -> raw bytes
  if (/^[0-9a-fA-F]+$/.test(trimmed) && trimmed.length % 2 === 0) {
    const decoded = Buffer.from(trimmed, 'hex');
    if (decoded.length < 32) {
      throw new CryptoConfigError(
        'Hex MASTER_ENCRYPTION_KEY must represent at least 32 bytes (64 hex characters).',
      );
    }
    if (new Set(decoded).size < 8) {
      throw new CryptoConfigError('MASTER_ENCRYPTION_KEY has insufficient entropy.');
    }
    return decoded;
  }

  // Standard base64/base64url encoded 32+ bytes or high-entropy passphrase (>= 32 chars)
  if (trimmed.length < 32) {
    throw new CryptoConfigError(
      'MASTER_ENCRYPTION_KEY is too short. Provide at least 32 bytes (64 hex chars or 43+ base64 chars).',
    );
  }

  const uniqueChars = new Set(trimmed);
  if (uniqueChars.size < 10) {
    throw new CryptoConfigError(
      'MASTER_ENCRYPTION_KEY has insufficient character entropy (minimum 10 distinct characters).',
    );
  }

  return Buffer.from(trimmed, 'utf8');
}

function getOrCreateDevMasterKey(customPath?: string): Buffer {
  const keyPath = customPath
    ? path.resolve(customPath)
    : path.resolve(process.cwd(), 'data', '.dev-master.key');

  if (cachedDevKey && cachedDevKey.path === keyPath) {
    return cachedDevKey.raw;
  }

  try {
    if (fs.existsSync(keyPath)) {
      const content = fs.readFileSync(keyPath, 'utf8').trim();
      const parsed = parseAndValidateMasterKey(content);
      cachedDevKey = { path: keyPath, raw: parsed };
      return parsed;
    }
  } catch (err) {
    if (err instanceof CryptoConfigError) {
      throw err;
    }
    // Fall through to re-create only if read failed due to missing file
  }

  const generated = crypto.randomBytes(32);
  const hex = generated.toString('hex');
  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  try {
    fs.writeFileSync(keyPath, `${hex}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    cachedDevKey = { path: keyPath, raw: generated };
    return generated;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EEXIST') {
      const existing = fs.readFileSync(keyPath, 'utf8').trim();
      const parsed = parseAndValidateMasterKey(existing);
      cachedDevKey = { path: keyPath, raw: parsed };
      return parsed;
    }
    throw err;
  }
}

// ---- Versioned master keys ----------------------------------------------------------------
// MASTER_ENCRYPTION_KEY_V1, MASTER_ENCRYPTION_KEY_V2, ... hold versioned master keys.
// ACTIVE_KEY_VERSION ("V2" or "2") selects the one used for new encryptions (default: highest).
// The legacy MASTER_ENCRYPTION_KEY stays readable as version "legacy" and is the active key
// only when no versioned key is configured.

const VERSIONED_KEY_ENV = /^MASTER_ENCRYPTION_KEY_V(\d+)$/;
export const LEGACY_KEY_VERSION = 'legacy';

export function normalizeKeyVersion(raw: string): string {
  const m = /^v?(\d+)$/i.exec(raw.trim());
  if (m) return `V${Number(m[1])}`;
  if (raw.trim().toLowerCase() === LEGACY_KEY_VERSION) return LEGACY_KEY_VERSION;
  throw new CryptoConfigError(`Invalid key version "${raw}". Use V1, V2, ...`);
}

function versionNumber(version: string): number {
  return version === LEGACY_KEY_VERSION ? 0 : Number(version.slice(1));
}

/** Reads the env keyring. Weak or malformed keys throw (fail closed). */
export function loadEnvKeyring(env: NodeJS.ProcessEnv = process.env): {
  keys: Map<string, Buffer>;
  active: string | null;
} {
  const keys = new Map<string, Buffer>();
  for (const [name, value] of Object.entries(env)) {
    const m = VERSIONED_KEY_ENV.exec(name);
    if (m && value && value.trim()) {
      keys.set(`V${Number(m[1])}`, parseAndValidateMasterKey(value));
    }
  }
  const legacy = env.MASTER_ENCRYPTION_KEY;
  if (legacy && legacy.trim()) keys.set(LEGACY_KEY_VERSION, parseAndValidateMasterKey(legacy));
  if (keys.size === 0) return { keys, active: null };

  const requested = env.ACTIVE_KEY_VERSION?.trim();
  let active: string;
  if (requested) {
    active = normalizeKeyVersion(requested);
    if (!keys.has(active)) {
      throw new CryptoConfigError(`ACTIVE_KEY_VERSION ${active} has no matching key in the environment.`);
    }
  } else {
    active = [...keys.keys()].sort((a, b) => versionNumber(b) - versionNumber(a))[0];
  }
  return { keys, active };
}

export function deriveKekFromMaterial(masterMaterial: Buffer): { kek: Buffer; keyId: string } {
  const derived = crypto.hkdfSync('sha256', masterMaterial, HKDF_SALT, HKDF_INFO, 32);
  const kek = Buffer.from(derived);
  const keyId = `kek-${crypto.createHash('sha256').update(kek).digest('hex').slice(0, 12)}`;
  return { kek, keyId };
}

interface KekSelector {
  version?: string;
  keyId?: string;
}

function deriveKek(
  options?: CryptoEnvelopeOptions,
  selector?: KekSelector,
): { kek: Buffer; keyId: string; keyVersion?: string } {
  if (options?.masterKey !== undefined) {
    return deriveKekFromMaterial(parseAndValidateMasterKey(options.masterKey));
  }

  const ring = loadEnvKeyring();
  if (ring.active) {
    // Decrypt path: prefer the version stamped on the envelope, then match by key id.
    let version: string | undefined;
    if (selector?.version) {
      try {
        const v = normalizeKeyVersion(selector.version);
        if (ring.keys.has(v)) version = v;
      } catch {
        /* fall through to key-id match */
      }
    }
    if (!version && selector?.keyId) {
      for (const [v, material] of ring.keys) {
        const candidate = deriveKekFromMaterial(material);
        const hit = candidate.keyId === selector.keyId;
        candidate.kek.fill(0);
        if (hit) {
          version = v;
          break;
        }
      }
    }
    version ??= ring.active;
    return { ...deriveKekFromMaterial(ring.keys.get(version)!), keyVersion: version };
  }

  if (process.env.NODE_ENV === 'production') {
    throw new CryptoConfigError(
      'MASTER_ENCRYPTION_KEY environment variable is required when NODE_ENV=production.',
    );
  }
  return deriveKekFromMaterial(getOrCreateDevMasterKey(options?.devKeyPath));
}

/**
 * Pluggable source of master-key material. The default reads env vars; a GCP/AWS KMS
 * implementation can decrypt a KMS-wrapped master key at startup and return the bytes here.
 * shortcut: the synchronous encrypt/decrypt path reads the env keyring directly; the provider
 * feeds the async rotation tooling. Make encrypt/decrypt async if per-call KMS calls are needed.
 */
export interface KmsKeyProvider {
  readonly name: string;
  activeVersion(): Promise<string>;
  listVersions(): Promise<string[]>;
  /** Raw master key bytes for a version. The caller zeroes the buffer when done. */
  getMasterKeyMaterial(version: string): Promise<Buffer>;
}

export class EnvKeyProvider implements KmsKeyProvider {
  readonly name = 'env';
  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

  async activeVersion(): Promise<string> {
    const { active } = loadEnvKeyring(this.env);
    if (!active) throw new CryptoConfigError('No master encryption key configured.');
    return active;
  }

  async listVersions(): Promise<string[]> {
    return [...loadEnvKeyring(this.env).keys.keys()];
  }

  async getMasterKeyMaterial(version: string): Promise<Buffer> {
    const material = loadEnvKeyring(this.env).keys.get(normalizeKeyVersion(version));
    if (!material) throw new CryptoConfigError(`Master key version ${version} is not configured.`);
    return Buffer.from(material);
  }
}

/**
 * Re-wraps only the DEK of an envelope under a new KEK. The data ciphertext, IV and tag
 * are untouched and the plaintext is never produced. Returns the same object when the
 * envelope already uses the target key (idempotent).
 */
export function rewrapEnvelope(
  envelope: EncryptedEnvelope,
  from: { kek: Buffer; keyId: string },
  to: { kek: Buffer; keyId: string; keyVersion?: string },
): EncryptedEnvelope {
  if (envelope.keyId === to.keyId) return envelope;
  if (envelope.keyId !== from.keyId) {
    throw new CryptoDecryptError('Envelope was not wrapped with the supplied source key.');
  }

  let dek: Buffer | null = null;
  try {
    const decipher = crypto.createDecipheriv(AES_ALGO, from.kek, Buffer.from(envelope.wrappedDekIv, 'base64'), {
      authTagLength: AUTH_TAG_BYTES,
    });
    decipher.setAAD(Buffer.from(`dek-wrap:v1:${envelope.keyId}`, 'utf8'));
    decipher.setAuthTag(Buffer.from(envelope.wrappedDekTag, 'base64'));
    dek = Buffer.concat([decipher.update(Buffer.from(envelope.wrappedDek, 'base64')), decipher.final()]);
    if (dek.length !== DEK_BYTES) throw new CryptoDecryptError('Unwrapped DEK has invalid length.');

    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv(AES_ALGO, to.kek, iv, { authTagLength: AUTH_TAG_BYTES });
    cipher.setAAD(Buffer.from(`dek-wrap:v1:${to.keyId}`, 'utf8'));
    const wrapped = Buffer.concat([cipher.update(dek), cipher.final()]);
    const next: EncryptedEnvelope = {
      ...envelope,
      keyId: to.keyId,
      wrappedDekIv: iv.toString('base64'),
      wrappedDekTag: cipher.getAuthTag().toString('base64'),
      wrappedDek: wrapped.toString('base64'),
    };
    if (to.keyVersion) next.keyVersion = to.keyVersion;
    else delete next.keyVersion;
    return next;
  } catch (err) {
    if (err instanceof CryptoDecryptError) throw err;
    throw new CryptoDecryptError('Failed to re-wrap DEK (authentication failed or wrong key).');
  } finally {
    dek?.fill(0);
  }
}

/** Reset cached dev master key (useful in unit tests). */
export function resetDevMasterKeyCache(): void {
  cachedDevKey = null;
}

/** Verify that master encryption key configuration is valid (fail-fast on server startup). */
export function assertEncryptionReady(options?: CryptoEnvelopeOptions): { keyId: string } {
  const { kek, keyId } = deriveKek(options);
  kek.fill(0);
  return { keyId };
}

export function isEncryptedEnvelope(value: unknown): value is EncryptedEnvelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    v.v === 1 &&
    v.alg === 'aes-256-gcm' &&
    typeof v.keyId === 'string' &&
    typeof v.wrappedDekIv === 'string' &&
    typeof v.wrappedDekTag === 'string' &&
    typeof v.wrappedDek === 'string' &&
    typeof v.iv === 'string' &&
    typeof v.tag === 'string' &&
    typeof v.ciphertext === 'string'
  );
}

/**
 * Envelope-encrypts a plaintext secret using AES-256-GCM:
 * 1. Generates a fresh 32-byte random Data Encryption Key (DEK).
 * 2. Encrypts plaintext with DEK + fresh 12-byte IV (+ optional AAD).
 * 3. Wraps the DEK using the KEK derived from MASTER_ENCRYPTION_KEY + fresh 12-byte IV.
 */
export function encryptSecret(
  plaintext: string,
  options?: CryptoEnvelopeOptions,
): EncryptedEnvelope {
  const { kek, keyId, keyVersion } = deriveKek(options);
  const dek = crypto.randomBytes(DEK_BYTES);

  try {
    // 1. Encrypt payload with DEK
    const dataIv = crypto.randomBytes(IV_BYTES);
    const dataCipher = crypto.createCipheriv(AES_ALGO, dek, dataIv, {
      authTagLength: AUTH_TAG_BYTES,
    });
    if (options?.aad) {
      dataCipher.setAAD(Buffer.from(options.aad, 'utf8'));
    }
    const ciphertext = Buffer.concat([
      dataCipher.update(plaintext, 'utf8'),
      dataCipher.final(),
    ]);
    const dataTag = dataCipher.getAuthTag();

    // 2. Wrap DEK with KEK
    const wrapIv = crypto.randomBytes(IV_BYTES);
    const wrapCipher = crypto.createCipheriv(AES_ALGO, kek, wrapIv, {
      authTagLength: AUTH_TAG_BYTES,
    });
    wrapCipher.setAAD(Buffer.from(`dek-wrap:v1:${keyId}`, 'utf8'));
    const wrappedDek = Buffer.concat([wrapCipher.update(dek), wrapCipher.final()]);
    const wrapTag = wrapCipher.getAuthTag();

    return {
      v: 1,
      alg: 'aes-256-gcm',
      keyId,
      ...(keyVersion ? { keyVersion } : {}),
      wrappedDekIv: wrapIv.toString('base64'),
      wrappedDekTag: wrapTag.toString('base64'),
      wrappedDek: wrappedDek.toString('base64'),
      iv: dataIv.toString('base64'),
      tag: dataTag.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    };
  } finally {
    dek.fill(0);
    kek.fill(0);
  }
}

/**
 * Unwraps the DEK with the KEK and decrypts the AES-256-GCM ciphertext.
 * Throws CryptoDecryptError on tampered ciphertext, wrong key, or AAD mismatch.
 */
export function decryptSecret(
  envelope: EncryptedEnvelope,
  options?: CryptoEnvelopeOptions,
): string {
  if (!isEncryptedEnvelope(envelope)) {
    throw new CryptoDecryptError('Invalid encrypted envelope structure.');
  }

  const { kek, keyId } = deriveKek(options, { version: envelope.keyVersion, keyId: envelope.keyId });
  let dek: Buffer | null = null;

  try {
    const wrapIv = Buffer.from(envelope.wrappedDekIv, 'base64');
    const wrapTag = Buffer.from(envelope.wrappedDekTag, 'base64');
    const wrappedDek = Buffer.from(envelope.wrappedDek, 'base64');

    if (wrapIv.length !== IV_BYTES || wrapTag.length !== AUTH_TAG_BYTES) {
      throw new CryptoDecryptError('Malformed wrapped DEK metadata.');
    }

    const wrapDecipher = crypto.createDecipheriv(AES_ALGO, kek, wrapIv, {
      authTagLength: AUTH_TAG_BYTES,
    });
    wrapDecipher.setAAD(Buffer.from(`dek-wrap:v1:${envelope.keyId || keyId}`, 'utf8'));
    wrapDecipher.setAuthTag(wrapTag);
    dek = Buffer.concat([wrapDecipher.update(wrappedDek), wrapDecipher.final()]);

    if (dek.length !== DEK_BYTES) {
      throw new CryptoDecryptError('Unwrapped DEK has invalid length.');
    }

    const dataIv = Buffer.from(envelope.iv, 'base64');
    const dataTag = Buffer.from(envelope.tag, 'base64');
    const ciphertext = Buffer.from(envelope.ciphertext, 'base64');

    if (dataIv.length !== IV_BYTES || dataTag.length !== AUTH_TAG_BYTES) {
      throw new CryptoDecryptError('Malformed ciphertext IV or authentication tag.');
    }

    const dataDecipher = crypto.createDecipheriv(AES_ALGO, dek, dataIv, {
      authTagLength: AUTH_TAG_BYTES,
    });
    if (options?.aad) {
      dataDecipher.setAAD(Buffer.from(options.aad, 'utf8'));
    }
    dataDecipher.setAuthTag(dataTag);

    const plaintext = Buffer.concat([
      dataDecipher.update(ciphertext),
      dataDecipher.final(),
    ]);
    return plaintext.toString('utf8');
  } catch (err) {
    if (err instanceof CryptoConfigError || err instanceof CryptoDecryptError) {
      throw err;
    }
    throw new CryptoDecryptError('Failed to decrypt secret envelope (authentication failed or wrong key).');
  } finally {
    if (dek) dek.fill(0);
    kek.fill(0);
  }
}

export function encryptJson<T>(
  value: T,
  options?: CryptoEnvelopeOptions,
): EncryptedEnvelope {
  return encryptSecret(JSON.stringify(value), options);
}

export function decryptJson<T>(
  envelope: EncryptedEnvelope,
  options?: CryptoEnvelopeOptions,
): T {
  const raw = decryptSecret(envelope, options);
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new CryptoDecryptError('Decrypted envelope payload is not valid JSON.');
  }
}

/**
 * Masks an API key or secret for safe display in UI and logs.
 * Empty -> '', < 10 chars -> '••••••••', >= 10 chars -> 'first4••••last4'.
 */
export function maskSecret(secret?: string | null): string {
  const trimmed = secret?.trim() ?? '';
  if (!trimmed) return '';
  if (trimmed.length < 10) return '••••••••';
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

const SAFE_LOG_KEYS = new Set([
  'maskedkey',
  'keypreview',
  'apikeypreview',
  'apikeymasked',
  'secretpreview',
  'secretmasked',
  'credentialspreview',
  'hasapikey',
  'hassecret',
  'hascredentials',
  'hascredentialsjson',
  'dailytokenquota',
  'tokensused',
  'tokensin',
  'tokensout',
  'maxtokens',
  'tokencount',
  'keyid',
  'idempotencykey',
  'authmode',
  'authmethod',
  'lastteststatus',
]);

const SENSITIVE_KEY_REGEX =
  /(password|passwd|pwd|passphrase|secret|token|apikey|api_key|api-key|authorization|cookie|privatekey|private_key|credential|wrappeddek|masterkey|master_key|encryptionkey|encryption_key|database_url|redis_url|connectionstring|x-api-key)/i;

const INLINE_SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: '[REDACTED_PRIVATE_KEY]',
  },
  {
    pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    replacement: '$1 [REDACTED]',
  },
  {
    pattern: /\b(sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{12,}|gsk_[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{12,})\b/g,
    replacement: '[REDACTED]',
  },
  {
    pattern: /\b((?:postgres(?:ql)?|redis|rediss|https?|amqp|mongodb(?:\+srv)?):\/\/)([^:\s/@]+:[^@\s/]+|:[ ^@\s/]+|[^@\s/]+)@/gi,
    replacement: '$1[REDACTED]@',
  },
];

function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9_-]/g, '');
  const compact = normalized.replace(/[-_]/g, '');
  if (SAFE_LOG_KEYS.has(compact)) return false;
  return SENSITIVE_KEY_REGEX.test(normalized);
}

function redactString(value: string, extraSecrets: readonly string[]): string {
  let out = value;
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 6 && out.includes(secret)) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  for (const { pattern, replacement } of INLINE_SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/**
 * Deeply clones and redacts secrets from arbitrary log payloads (objects, arrays,
 * strings, Errors, Maps, Sets) while handling circular references safely.
 */
export function redactSecretsForLogs<T>(
  input: T,
  extraSecrets: readonly string[] = [],
): T {
  const seen = new WeakMap<object, unknown>();

  function walk(val: unknown): unknown {
    if (val === null || val === undefined) return val;
    if (typeof val === 'string') return redactString(val, extraSecrets);
    if (typeof val !== 'object') return val;

    if (val instanceof Date) return new Date(val.getTime());
    if (Buffer.isBuffer(val)) return `[Buffer(${val.length})]`;

    if (seen.has(val)) {
      return '[Circular]';
    }

    if (val instanceof Error) {
      const redactedErr: Record<string, unknown> = {
        name: val.name,
        message: redactString(val.message, extraSecrets),
      };
      if (val.stack) {
        redactedErr.stack = redactString(val.stack, extraSecrets);
      }
      seen.set(val, redactedErr);
      for (const [k, v] of Object.entries(val)) {
        redactedErr[k] = isSensitiveKey(k) ? '[REDACTED]' : walk(v);
      }
      return redactedErr;
    }

    if (Array.isArray(val)) {
      const out: unknown[] = [];
      seen.set(val, out);
      for (const item of val) {
        out.push(walk(item));
      }
      return out;
    }

    if (val instanceof Map) {
      const out: Record<string, unknown> = {};
      seen.set(val, out);
      for (const [k, v] of val.entries()) {
        const keyStr = String(k);
        out[keyStr] = isSensitiveKey(keyStr) ? '[REDACTED]' : walk(v);
      }
      return out;
    }

    if (val instanceof Set) {
      const out: unknown[] = [];
      seen.set(val, out);
      for (const item of val.values()) {
        out.push(walk(item));
      }
      return out;
    }

    if (isEncryptedEnvelope(val)) {
      return {
        v: val.v,
        alg: val.alg,
        keyId: val.keyId,
        ciphertext: '[REDACTED_ENVELOPE]',
      };
    }

    const out: Record<string, unknown> = {};
    seen.set(val, out);
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (isSensitiveKey(k)) {
        out[k] = v === null || v === undefined || v === '' ? v : '[REDACTED]';
      } else {
        out[k] = walk(v);
      }
    }
    return out;
  }

  return walk(input) as T;
}

function scryptAsync(
  password: string,
  salt: Buffer,
  keylen: number,
  options: crypto.ScryptOptions,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, options, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

/**
 * Hashes a user password with Node built-in crypto.scrypt (no native C++ addons).
 * Format: scrypt$N=16384,r=8,p=1$<saltBase64>$<hashBase64>
 */
export async function hashPassword(password: string): Promise<string> {
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('Password must be a non-empty string.');
  }
  const salt = crypto.randomBytes(SCRYPT_SALT_BYTES);
  const derived = await scryptAsync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return `scrypt$N=${SCRYPT_N},r=${SCRYPT_R},p=${SCRYPT_P}$${salt.toString('base64')}$${derived.toString('base64')}`;
}

/**
 * Verifies a plaintext password against a stored scrypt hash using constant-time comparison.
 */
export async function verifyPassword(
  password: string,
  storedHash: string,
): Promise<boolean> {
  if (typeof password !== 'string' || !password || typeof storedHash !== 'string' || !storedHash) {
    return false;
  }

  const parts = storedHash.split('$');
  if (parts.length !== 4 || parts[0] !== 'scrypt') {
    return false;
  }

  const paramMap = new Map<string, number>();
  for (const segment of parts[1].split(',')) {
    const [k, v] = segment.split('=');
    const num = Number(v);
    if (!k || !Number.isInteger(num) || num <= 0) return false;
    paramMap.set(k, num);
  }

  const N = paramMap.get('N');
  const r = paramMap.get('r');
  const p = paramMap.get('p');
  if (!N || !r || !p) return false;
  // Guard against maliciously huge parameters
  if (N > 131072 || r > 32 || p > 8) return false;

  const salt = Buffer.from(parts[2], 'base64');
  const expected = Buffer.from(parts[3], 'base64');
  if (salt.length < 8 || expected.length < 16 || expected.length > 128) {
    return false;
  }

  try {
    const derived = await scryptAsync(password, salt, expected.length, {
      N,
      r,
      p,
      maxmem: SCRYPT_MAXMEM,
    });
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

/** Generates a cryptographically strong 256-bit base64url session token. */
export function generateSessionToken(byteLength = 32): string {
  if (byteLength < 16) {
    throw new Error('Session token byteLength must be at least 16.');
  }
  return crypto.randomBytes(byteLength).toString('base64url');
}

/** Hashes a raw session token with SHA-256 hex for safe database storage. */
export function hashSessionToken(token: string): string {
  if (typeof token !== 'string' || !token) {
    throw new Error('Session token must be a non-empty string.');
  }
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Constant-time verification of a raw session token against its stored SHA-256 hex digest. */
export function verifySessionTokenHash(token: string, expectedHexHash: string): boolean {
  if (!token || !expectedHexHash) return false;
  const computed = Buffer.from(hashSessionToken(token), 'hex');
  const expected = Buffer.from(expectedHexHash, 'hex');
  if (computed.length !== expected.length) return false;
  return crypto.timingSafeEqual(computed, expected);
}
