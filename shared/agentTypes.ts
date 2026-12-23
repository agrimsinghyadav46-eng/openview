import type {
  AIChartAction,
  AgentProviderId,
  AgentRunRequest,
  AgentRunResponse,
  AgentToolStep,
} from './types.js';

// ============================================================================
// Hardened AI Trading Agent Contracts (Milestone 4 — Pillar 5)
// Shared between backend services/routes and frontend AIAssistantPanel/apiClient.
// ============================================================================

export type PendingAgentActionKind = 'order_submit' | 'order_cancel' | 'bot_deploy';

export type PendingAgentActionStatus = 'pending' | 'confirmed' | 'rejected' | 'expired';

export const PENDING_AGENT_ACTION_KINDS: readonly PendingAgentActionKind[] = [
  'order_submit',
  'order_cancel',
  'bot_deploy',
] as const;

export interface PendingAgentAction {
  id: string;
  kind: PendingAgentActionKind;
  symbol: string;
  summary: string;
  riskNote?: string;
  payload: Record<string, unknown>;
  status: PendingAgentActionStatus;
  createdAt: number;
  expiresAt: number;
}

export interface AgentQuotaSummary {
  dailyTokenQuota: number;
  tokensUsedToday: number;
  tokensRemaining: number;
  estimatedCostUsdToday: number;
  resetsAt: string;
}

export interface AgentFailoverRecord {
  fromProvider: string;
  toProvider: string;
  reason: string;
}

export type AgentStreamEvent =
  | { type: 'status'; message: string; provider?: string; model?: string }
  | { type: 'failover'; fromProvider: string; toProvider: string; reason: string }
  | { type: 'step'; step: AgentToolStep }
  | { type: 'token'; delta: string }
  | { type: 'confirmation_required'; action: PendingAgentAction }
  | { type: 'quota'; quota: AgentQuotaSummary }
  | {
      type: 'done';
      text: string;
      provider: string;
      model: string;
      sessionId: string;
      steps: AgentToolStep[];
      chartActions: AIChartAction[];
      pendingActions: PendingAgentAction[];
      tokensIn: number;
      tokensOut: number;
      estimatedCostUsd: number;
      durationMs: number;
    }
  | { type: 'error'; code: string; message: string };

export interface AgentSessionMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  provider?: string;
  model?: string;
  steps?: AgentToolStep[];
  chartActions?: AIChartAction[];
  pendingActions?: PendingAgentAction[];
  tokensIn?: number;
  tokensOut?: number;
  estimatedCostUsd?: number;
  durationMs?: number;
  createdAt: string;
}

export interface AgentSessionSummary {
  id: string;
  userId: string;
  title: string;
  symbol: string;
  timeframe: string;
  providerId: string;
  messageCount: number;
  tokensUsed: number;
  estimatedCostUsd: number;
  createdAt: string;
  updatedAt: string;
}

export interface AgentSessionDetail extends AgentSessionSummary {
  messages: AgentSessionMessage[];
}

export interface AgentAuditLogDto {
  id: string;
  sessionId: string | null;
  userId: string;
  providerId: string;
  model: string;
  toolName: string;
  argsSummary: Record<string, unknown>;
  resultStatus: string;
  requiresConfirmation: boolean;
  confirmedByUser: boolean;
  tokensIn: number;
  tokensOut: number;
  latencyMs: number;
  createdAt: string;
}

export interface HardenedAgentRunRequest extends Omit<AgentRunRequest, 'thinkingLevel'> {
  sessionId?: string;
  title?: string;
  thinkingLevel?: 'LOW' | 'MEDIUM' | 'HIGH' | 'minimal' | 'low' | 'medium' | 'high';
}

export interface HardenedAgentRunResponse extends AgentRunResponse {
  sessionId?: string;
  pendingActions?: PendingAgentAction[];
  quota?: AgentQuotaSummary;
  tokensIn?: number;
  tokensOut?: number;
  estimatedCostUsd?: number;
  failovers?: AgentFailoverRecord[];
  provider?: AgentProviderId;
}

export interface AgentQuotaResponse {
  ok: true;
  quota: AgentQuotaSummary;
}

export interface AgentSessionsResponse {
  ok: true;
  sessions: AgentSessionSummary[];
}

export interface AgentSessionDetailResponse {
  ok: true;
  session: AgentSessionDetail;
}

export interface AgentAuditLogsResponse {
  ok: true;
  logs: AgentAuditLogDto[];
}

export interface AgentActionResolutionResponse {
  ok: boolean;
  action?: PendingAgentAction;
  executionResult?: unknown;
  code?: string;
  message?: string;
}
