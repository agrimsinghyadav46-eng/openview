export type UserRole = 'user' | 'admin';

export type SecretCategory = 'ai' | 'market_data' | 'broker' | 'webhook';

export interface AuthUser {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
  dailyTokenQuota: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface AuthMeResponse {
  ok: true;
  authenticated: boolean;
  user: AuthUser | null;
}

export interface AuthRegisterRequest {
  email: string;
  password: string;
  displayName: string;
}

export interface AuthLoginRequest {
  email: string;
  password: string;
}

export interface AuthSuccessResponse {
  ok: true;
  user: AuthUser;
}

export interface AuthLogoutResponse {
  ok: true;
}

export interface AuthSessionSummary {
  id: string;
  userAgent: string | null;
  ipAddress: string | null;
  createdAt: string;
  expiresAt: string;
  current: boolean;
}

export interface AuthSessionsResponse {
  ok: true;
  sessions: AuthSessionSummary[];
}

export interface AdminUsersResponse {
  ok: true;
  users: AuthUser[];
}

export interface AdminUpdateRoleRequest {
  role: UserRole;
}

export interface AdminUpdateRoleResponse {
  ok: true;
  user: AuthUser;
}

export interface ProviderSecretSummary {
  id: string;
  providerId: string;
  category: SecretCategory;
  label: string;
  hasSecret: boolean;
  maskedKey: string;
  encrypted: boolean;
  baseUrl: string | null;
  model: string | null;
  config: Record<string, unknown>;
  enabled: boolean;
  isDefault: boolean;
  lastTestedAt: string | null;
  lastTestStatus: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SecretsListResponse {
  ok: true;
  secrets: ProviderSecretSummary[];
}

export interface SecretUpsertRequest {
  providerId: string;
  category: SecretCategory;
  label?: string;
  apiKey?: string;
  apiSecret?: string;
  baseUrl?: string;
  model?: string;
  config?: Record<string, unknown>;
  enabled?: boolean;
  isDefault?: boolean;
}

export interface SecretUpsertResponse {
  ok: true;
  secret: ProviderSecretSummary;
}

export interface SecretDeleteResponse {
  ok: true;
}
