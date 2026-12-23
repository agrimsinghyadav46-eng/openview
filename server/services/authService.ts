import crypto from 'node:crypto';
import { and, asc, desc, eq, gt, isNull, sql } from 'drizzle-orm';
import type {
  AuthSessionSummary,
  AuthUser,
  UserRole,
} from '../../shared/authTypes.js';
import { getDb, type AppDb } from '../db/client.js';
import {
  authTokens,
  chartLayouts,
  loginAttempts,
  sessions,
  tradingAccounts,
  users,
  watchlists,
  type User,
} from '../db/schema.js';
import {
  generateSessionToken,
  hashPassword,
  hashSessionToken,
  verifyPassword,
  verifySessionTokenHash,
} from '../security/cryptoEnvelope.js';
import { validatePasswordStrength } from '../security/passwordPolicy.js';

export const DEFAULT_WATCHLIST_SYMBOLS: readonly string[] = [
  'AAPL',
  'MSFT',
  'NVDA',
  'TSLA',
  'BTCUSDT',
  'ETHUSDT',
  'XAUUSD',
  'EURUSD',
  'SPY',
];

export const DEFAULT_PAPER_INITIAL_BALANCE = 100_000;

/**
 * Valid-format scrypt hash used for constant-time dummy verification when a login
 * email does not exist, preventing user-enumeration timing leaks.
 */
const DUMMY_PASSWORD_HASH =
  'scrypt$N=16384,r=8,p=1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==';

export type AuthErrorCode =
  | 'EMAIL_EXISTS'
  | 'INVALID_CREDENTIALS'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'SESSION_NOT_FOUND'
  | 'USER_NOT_FOUND'
  | 'BAD_REQUEST'
  | 'ACCOUNT_LOCKED'
  | 'INVALID_TOKEN';

export class AuthServiceError extends Error {
  readonly statusCode: number;
  readonly code: AuthErrorCode;
  readonly retryAfterSeconds?: number;

  constructor(message: string, statusCode: number, code: AuthErrorCode, retryAfterSeconds?: number) {
    super(message);
    this.name = 'AuthServiceError';
    this.statusCode = statusCode;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

// ---- Progressive login lockout (per email + IP) -------------------------------------------
export const LOCKOUT_FREE_ATTEMPTS = 3;
export const LOCKOUT_BASE_SECONDS = 15;
export const LOCKOUT_MAX_SECONDS = 15 * 60;
/** Failure counters older than this are forgotten. */
const LOCKOUT_RESET_AFTER_MS = 60 * 60 * 1000;

/** Delay after the Nth consecutive failure: 0 for the free attempts, then 15s, 30s, 60s... capped. */
export function lockoutSecondsForFailures(failures: number): number {
  if (failures <= LOCKOUT_FREE_ATTEMPTS) return 0;
  const exp = Math.min(failures - LOCKOUT_FREE_ATTEMPTS - 1, 16);
  return Math.min(LOCKOUT_BASE_SECONDS * 2 ** exp, LOCKOUT_MAX_SECONDS);
}

function loginAttemptKey(email: string, ip?: string | null): string {
  return crypto.createHash('sha256').update(`${email}|${ip ?? 'unknown'}`, 'utf8').digest('hex');
}

// ---- Sessions: sliding + absolute expiry --------------------------------------------------
const SESSION_TOUCH_INTERVAL_MS = 60_000;

export function getSessionAbsoluteTtlMs(): number {
  const raw = Number(process.env.SESSION_ABSOLUTE_TTL_DAYS || '30');
  const days = Number.isFinite(raw) && raw >= 1 && raw <= 365 ? raw : 30;
  return Math.max(Math.round(days * 24 * 60 * 60 * 1000), getSessionTtlMs());
}

export const EMAIL_VERIFY_TTL_MS = 24 * 60 * 60 * 1000;
export const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;
export type AuthTokenKind = 'email_verify' | 'password_reset';

export interface SessionAuthResult {
  user: {
    id: string;
    email: string;
    displayName: string;
    role: UserRole;
    dailyTokenQuota: number;
  };
  sessionId: string;
}

export interface AuthSessionIssued {
  user: AuthUser;
  sessionId: string;
  sessionToken: string;
  expiresAt: Date;
}

export interface RegisterUserInput {
  email: string;
  password: string;
  displayName: string;
  userAgent?: string | null;
  ipAddress?: string | null;
}

export interface LoginUserInput {
  email: string;
  password: string;
  /** Session token presented with the login request; revoked on success (rotation). */
  previousSessionToken?: string | null;
  userAgent?: string | null;
  ipAddress?: string | null;
}

export function getSessionTtlMs(): number {
  const rawDays = Number(process.env.SESSION_TTL_DAYS || '14');
  const days = Number.isFinite(rawDays) && rawDays >= 1 && rawDays <= 90 ? rawDays : 14;
  return Math.round(days * 24 * 60 * 60 * 1000);
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function toPublicAuthUser(row: User): AuthUser {
  return {
    id: row.id,
    email: row.email,
    displayName: row.displayName,
    role: row.role,
    dailyTokenQuota: row.dailyTokenQuota,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function isUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { code?: string; cause?: { code?: string }; message?: string };
  const code = candidate.code ?? candidate.cause?.code;
  if (code === '23505') return true;
  const msg = String(candidate.message ?? '').toLowerCase();
  return msg.includes('duplicate key') || msg.includes('unique constraint');
}

function sanitizeOptionalHeader(value?: string | null, maxLen = 256): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLen);
}

export async function registerUser(
  input: RegisterUserInput,
  db: AppDb = getDb(),
): Promise<AuthSessionIssued> {
  const email = normalizeEmail(input.email);
  const displayName = input.displayName.trim();

  if (!email) {
    throw new AuthServiceError('Email is required.', 400, 'BAD_REQUEST');
  }
  const weakness = validatePasswordStrength(input.password ?? '');
  if (weakness) {
    throw new AuthServiceError(weakness, 400, 'BAD_REQUEST');
  }
  if (!displayName) {
    throw new AuthServiceError('Display name is required.', 400, 'BAD_REQUEST');
  }

  const passwordHash = await hashPassword(input.password);
  const adminEmailEnv = process.env.ADMIN_EMAIL?.trim().toLowerCase() || '';
  try {
    return await db.transaction(async (tx) => {
      const existing = await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, email))
        .limit(1);

      if (existing.length > 0) {
        throw new AuthServiceError(
          'An account with this email already exists.',
          409,
          'EMAIL_EXISTS',
        );
      }

      const [countRow] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(users);
      const isFirstUser = Number(countRow?.count ?? 0) === 0;
      const matchesAdminEnv = Boolean(adminEmailEnv && email === adminEmailEnv);
      const role: UserRole = isFirstUser || matchesAdminEnv ? 'admin' : 'user';

      const [createdUser] = await tx
        .insert(users)
        .values({
          email,
          displayName,
          passwordHash,
          role,
        })
        .returning();

      // Provision default paper trading account ($100,000)
      await tx.insert(tradingAccounts).values({
        userId: createdUser.id,
        name: 'Primary Paper Account',
        mode: 'paper',
        brokerId: 'paper_internal',
        baseCurrency: 'USD',
        initialBalance: DEFAULT_PAPER_INITIAL_BALANCE,
        cashBalance: DEFAULT_PAPER_INITIAL_BALANCE,
        equity: DEFAULT_PAPER_INITIAL_BALANCE,
        buyingPower: DEFAULT_PAPER_INITIAL_BALANCE,
        dailyStartEquity: DEFAULT_PAPER_INITIAL_BALANCE,
      });

      // Provision default watchlist
      await tx.insert(watchlists).values({
        userId: createdUser.id,
        name: 'Default Watchlist',
        symbols: [...DEFAULT_WATCHLIST_SYMBOLS],
        isDefault: true,
      });

      // Provision default chart layout
      await tx.insert(chartLayouts).values({
        userId: createdUser.id,
        name: 'Default Layout',
        symbol: 'AAPL',
        timeframe: '1D',
        chartStyle: 'candles',
        indicators: [],
        drawings: [],
        appearance: {},
        isDefault: true,
      });

      const session = await issueSession(tx, createdUser.id, input.userAgent, input.ipAddress);
      return { user: toPublicAuthUser(createdUser), ...session };
    });
  } catch (err) {
    if (err instanceof AuthServiceError) throw err;
    if (isUniqueViolation(err)) {
      throw new AuthServiceError(
        'An account with this email already exists.',
        409,
        'EMAIL_EXISTS',
      );
    }
    throw err;
  }
}

export async function loginUser(
  input: LoginUserInput,
  db: AppDb = getDb(),
): Promise<AuthSessionIssued> {
  const email = normalizeEmail(input.email);
  const password = input.password ?? '';
  const attemptKey = loginAttemptKey(email, input.ipAddress);

  const [attempt] = await db
    .select()
    .from(loginAttempts)
    .where(eq(loginAttempts.key, attemptKey))
    .limit(1);
  if (attempt?.lockedUntil && attempt.lockedUntil.getTime() > Date.now()) {
    const retryAfter = Math.ceil((attempt.lockedUntil.getTime() - Date.now()) / 1000);
    throw new AuthServiceError(
      'Too many failed sign-in attempts. Try again later.',
      429,
      'ACCOUNT_LOCKED',
      retryAfter,
    );
  }

  const [foundUser] = await db
    .select()
    .from(users)
    .where(eq(users.email, email))
    .limit(1);

  let valid = false;
  if (!foundUser) {
    // Perform constant-cost scrypt verification to prevent timing-based account enumeration
    await verifyPassword(password || 'invalid', DUMMY_PASSWORD_HASH);
  } else {
    valid = await verifyPassword(password, foundUser.passwordHash);
  }

  if (!foundUser || !valid) {
    await recordLoginFailure(db, attemptKey, attempt);
    throw new AuthServiceError('Invalid email or password.', 401, 'INVALID_CREDENTIALS');
  }

  if (attempt) {
    await db.delete(loginAttempts).where(eq(loginAttempts.key, attemptKey));
  }

  // Session rotation: a session presented at login is retired, never reused.
  if (input.previousSessionToken) {
    await revokeSessionByToken(input.previousSessionToken, db).catch(() => false);
  }

  const session = await issueSession(db, foundUser.id, input.userAgent, input.ipAddress);
  return { user: toPublicAuthUser(foundUser), ...session };
}

async function recordLoginFailure(
  db: AppDb,
  key: string,
  previous: { failures: number; lastFailureAt: Date } | undefined,
): Promise<void> {
  const now = new Date();
  const stale = !previous || now.getTime() - previous.lastFailureAt.getTime() > LOCKOUT_RESET_AFTER_MS;
  const failures = (stale ? 0 : previous!.failures) + 1;
  const seconds = lockoutSecondsForFailures(failures);
  const lockedUntil = seconds > 0 ? new Date(now.getTime() + seconds * 1000) : null;
  await db
    .insert(loginAttempts)
    .values({ key, failures, lockedUntil, lastFailureAt: now })
    .onConflictDoUpdate({
      target: loginAttempts.key,
      set: { failures, lockedUntil, lastFailureAt: now },
    });
}

type SessionWriter = Pick<AppDb, 'insert'>;

/**
 * Creates a session. `expiresAt` slides forward on use (SESSION_TTL_DAYS) but never
 * past `absoluteExpiresAt` (SESSION_ABSOLUTE_TTL_DAYS). The returned `expiresAt` is
 * the absolute bound, used as the cookie lifetime.
 */
async function issueSession(
  writer: SessionWriter,
  userId: string,
  userAgent?: string | null,
  ipAddress?: string | null,
): Promise<Omit<AuthSessionIssued, 'user'>> {
  const rawToken = generateSessionToken(32);
  const now = Date.now();
  const absoluteExpiresAt = new Date(now + getSessionAbsoluteTtlMs());
  const expiresAt = new Date(Math.min(now + getSessionTtlMs(), absoluteExpiresAt.getTime()));
  const [created] = await writer
    .insert(sessions)
    .values({
      userId,
      tokenHash: hashSessionToken(rawToken),
      userAgent: sanitizeOptionalHeader(userAgent, 300),
      ipAddress: sanitizeOptionalHeader(ipAddress, 64),
      expiresAt,
      absoluteExpiresAt,
      lastSeenAt: new Date(now),
    })
    .returning();
  return { sessionId: created.id, sessionToken: rawToken, expiresAt: absoluteExpiresAt };
}

export async function authenticateSessionToken(
  rawToken: string,
  db: AppDb = getDb(),
): Promise<SessionAuthResult | null> {
  const trimmed = rawToken?.trim();
  if (!trimmed) return null;

  let tokenHash: string;
  try {
    tokenHash = hashSessionToken(trimmed);
  } catch {
    return null;
  }

  const now = new Date();
  const rows = await db
    .select({
      sessionId: sessions.id,
      tokenHash: sessions.tokenHash,
      lastSeenAt: sessions.lastSeenAt,
      absoluteExpiresAt: sessions.absoluteExpiresAt,
      userId: users.id,
      email: users.email,
      displayName: users.displayName,
      role: users.role,
      dailyTokenQuota: users.dailyTokenQuota,
    })
    .from(sessions)
    .innerJoin(users, eq(sessions.userId, users.id))
    .where(
      and(
        eq(sessions.tokenHash, tokenHash),
        isNull(sessions.revokedAt),
        gt(sessions.expiresAt, now),
        gt(sessions.absoluteExpiresAt, now),
      ),
    )
    .limit(1);

  const row = rows[0];
  if (!row) return null;

  if (!verifySessionTokenHash(trimmed, row.tokenHash)) {
    return null;
  }

  // Sliding expiry, throttled so reads do not become writes on every request.
  if (now.getTime() - row.lastSeenAt.getTime() > SESSION_TOUCH_INTERVAL_MS) {
    const slid = Math.min(now.getTime() + getSessionTtlMs(), row.absoluteExpiresAt.getTime());
    await db
      .update(sessions)
      .set({ lastSeenAt: now, expiresAt: new Date(slid) })
      .where(eq(sessions.id, row.sessionId))
      .catch(() => undefined);
  }

  return {
    user: {
      id: row.userId,
      email: row.email,
      displayName: row.displayName,
      role: row.role,
      dailyTokenQuota: row.dailyTokenQuota,
    },
    sessionId: row.sessionId,
  };
}
export async function revokeSessionByToken(
  rawToken: string,
  db: AppDb = getDb(),
): Promise<boolean> {
  const trimmed = rawToken?.trim();
  if (!trimmed) return false;

  const tokenHash = hashSessionToken(trimmed);
  const updated = await db
    .update(sessions)
    .set({ revokedAt: new Date() })
    .where(and(eq(sessions.tokenHash, tokenHash), isNull(sessions.revokedAt)))
    .returning({ id: sessions.id });

  return updated.length > 0;
}

export async function listUserSessions(
  userId: string,
  currentSessionId?: string,
  db: AppDb = getDb(),
): Promise<AuthSessionSummary[]> {
  const now = new Date();
  const rows = await db
    .select({
      id: sessions.id,
      userAgent: sessions.userAgent,
      ipAddress: sessions.ipAddress,
      createdAt: sessions.createdAt,
      expiresAt: sessions.expiresAt,
    })
    .from(sessions)
    .where(
      and(
        eq(sessions.userId, userId),
        isNull(sessions.revokedAt),
        gt(sessions.expiresAt, now),
      ),
    )
    .orderBy(desc(sessions.createdAt));

  return rows.map((row) => ({
    id: row.id,
    userAgent: row.userAgent ?? null,
    ipAddress: row.ipAddress ?? null,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    current: Boolean(currentSessionId && row.id === currentSessionId),
  }));
}

export async function revokeUserSessionById(
  userId: string,
  sessionId: string,
  db: AppDb = getDb(),
): Promise<boolean> {
  const updated = await db
    .update(sessions)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(sessions.id, sessionId),
        eq(sessions.userId, userId),
        isNull(sessions.revokedAt),
      ),
    )
    .returning({ id: sessions.id });

  return updated.length > 0;
}

export async function listAllUsers(db: AppDb = getDb()): Promise<AuthUser[]> {
  const rows = await db.select().from(users).orderBy(asc(users.createdAt));
  return rows.map(toPublicAuthUser);
}

export async function updateUserRole(
  targetUserId: string,
  role: UserRole,
  db: AppDb = getDb(),
): Promise<AuthUser | null> {
  const [updated] = await db
    .update(users)
    .set({
      role,
      updatedAt: new Date(),
    })
    .where(eq(users.id, targetUserId))
    .returning();

  return updated ? toPublicAuthUser(updated) : null;
}

// ---- Password change / reset, email verification ------------------------------------------

async function revokeAllUserSessions(db: Pick<AppDb, 'update'>, userId: string): Promise<void> {
  await db
    .update(sessions)
    .set({ revokedAt: new Date() })
    .where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)));
}

export interface ChangePasswordInput {
  userId: string;
  currentPassword: string;
  newPassword: string;
  userAgent?: string | null;
  ipAddress?: string | null;
}

/** Changes the password, revokes every existing session and issues a fresh one (rotation). */
export async function changePassword(
  input: ChangePasswordInput,
  db: AppDb = getDb(),
): Promise<AuthSessionIssued> {
  const [user] = await db.select().from(users).where(eq(users.id, input.userId)).limit(1);
  if (!user) throw new AuthServiceError('User not found.', 404, 'USER_NOT_FOUND');

  if (!(await verifyPassword(input.currentPassword ?? '', user.passwordHash))) {
    throw new AuthServiceError('Current password is incorrect.', 401, 'INVALID_CREDENTIALS');
  }
  const weakness = validatePasswordStrength(input.newPassword ?? '');
  if (weakness) throw new AuthServiceError(weakness, 400, 'BAD_REQUEST');
  if (input.newPassword === input.currentPassword) {
    throw new AuthServiceError('New password must differ from the current one.', 400, 'BAD_REQUEST');
  }

  const passwordHash = await hashPassword(input.newPassword);
  return db.transaction(async (tx) => {
    const now = new Date();
    const [updated] = await tx
      .update(users)
      .set({ passwordHash, passwordChangedAt: now, updatedAt: now })
      .where(eq(users.id, user.id))
      .returning();
    await revokeAllUserSessions(tx, user.id);
    const session = await issueSession(tx, user.id, input.userAgent, input.ipAddress);
    return { user: toPublicAuthUser(updated), ...session };
  });
}

export interface AuthTokenNotification {
  kind: AuthTokenKind;
  email: string;
  /** Raw single-use token; deliver by email. Never persisted or logged by this module. */
  token: string;
  expiresAt: Date;
}

export type AuthTokenNotifier = (notification: AuthTokenNotification) => void | Promise<void>;

let authTokenNotifier: AuthTokenNotifier | null = null;

/** Hook for the mail transport. Without one, issued tokens are discarded (nothing is logged). */
export function setAuthTokenNotifier(notifier: AuthTokenNotifier | null): void {
  authTokenNotifier = notifier;
}

async function createAuthToken(
  db: AppDb,
  userId: string,
  kind: AuthTokenKind,
  ttlMs: number,
): Promise<{ token: string; expiresAt: Date }> {
  const token = generateSessionToken(32);
  const expiresAt = new Date(Date.now() + ttlMs);
  await db.transaction(async (tx) => {
    // Only the newest outstanding token per user and kind stays valid.
    await tx
      .delete(authTokens)
      .where(
        and(eq(authTokens.userId, userId), eq(authTokens.kind, kind), isNull(authTokens.consumedAt)),
      );
    await tx
      .insert(authTokens)
      .values({ userId, kind, tokenHash: hashSessionToken(token), expiresAt });
  });
  return { token, expiresAt };
}

async function consumeAuthToken(
  db: AppDb,
  rawToken: string,
  kind: AuthTokenKind,
): Promise<string> {
  const trimmed = rawToken?.trim();
  if (!trimmed) throw new AuthServiceError('Invalid or expired token.', 400, 'INVALID_TOKEN');
  const [row] = await db
    .update(authTokens)
    .set({ consumedAt: new Date() })
    .where(
      and(
        eq(authTokens.tokenHash, hashSessionToken(trimmed)),
        eq(authTokens.kind, kind),
        isNull(authTokens.consumedAt),
        gt(authTokens.expiresAt, new Date()),
      ),
    )
    .returning({ userId: authTokens.userId });
  if (!row) throw new AuthServiceError('Invalid or expired token.', 400, 'INVALID_TOKEN');
  return row.userId;
}

/** Issues a verification token for the user. No-op when already verified. */
export async function requestEmailVerification(
  userId: string,
  db: AppDb = getDb(),
): Promise<boolean> {
  const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!user || user.emailVerifiedAt) return false;
  const { token, expiresAt } = await createAuthToken(db, user.id, 'email_verify', EMAIL_VERIFY_TTL_MS);
  await authTokenNotifier?.({ kind: 'email_verify', email: user.email, token, expiresAt });
  return true;
}

export async function confirmEmailVerification(
  rawToken: string,
  db: AppDb = getDb(),
): Promise<void> {
  const userId = await consumeAuthToken(db, rawToken, 'email_verify');
  await db
    .update(users)
    .set({ emailVerifiedAt: new Date(), updatedAt: new Date() })
    .where(eq(users.id, userId));
}

/** Always resolves without revealing whether the email has an account. */
export async function requestPasswordReset(
  email: string,
  db: AppDb = getDb(),
): Promise<void> {
  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.email, normalizeEmail(email)))
    .limit(1);
  if (!user) return;
  const { token, expiresAt } = await createAuthToken(db, user.id, 'password_reset', PASSWORD_RESET_TTL_MS);
  await authTokenNotifier?.({ kind: 'password_reset', email: user.email, token, expiresAt });
}

/** Sets a new password from a reset token and revokes all of the user's sessions. */
export async function resetPassword(
  rawToken: string,
  newPassword: string,
  db: AppDb = getDb(),
): Promise<void> {
  // Validate before consuming so a weak password does not burn the token.
  const weakness = validatePasswordStrength(newPassword ?? '');
  if (weakness) throw new AuthServiceError(weakness, 400, 'BAD_REQUEST');

  const userId = await consumeAuthToken(db, rawToken, 'password_reset');
  const passwordHash = await hashPassword(newPassword);
  await db.transaction(async (tx) => {
    const now = new Date();
    await tx
      .update(users)
      .set({ passwordHash, passwordChangedAt: now, updatedAt: now })
      .where(eq(users.id, userId));
    await revokeAllUserSessions(tx, userId);
  });
}
