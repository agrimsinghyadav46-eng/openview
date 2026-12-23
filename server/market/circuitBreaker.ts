import type { CircuitState } from '../../shared/marketDataTypes.js';

export interface CircuitBreakerOptions {
  /** Number of consecutive failures before tripping from closed -> open (default: 5). */
  failureThreshold?: number;
  /** Cooldown period in ms before transitioning open -> half_open (default: 30_000). */
  cooldownMs?: number;
  /** Maximum concurrent trial requests allowed in half_open (default: 1). */
  halfOpenMaxAttempts?: number;
  /** Injectable wall-clock function for deterministic tests (default: Date.now). */
  now?: () => number;
  /** Optional listener invoked on state transitions. */
  onStateChange?: (prev: CircuitState, next: CircuitState, reason?: string) => void;
}

export interface CircuitBreakerSnapshot {
  state: CircuitState;
  consecutiveFailures: number;
  lastError: string | null;
  openedAt: number | null;
  lastFailureAt: number | null;
  nextAttemptAt: number | null;
}

export class CircuitOpenError extends Error {
  readonly nextAttemptAt: number | null;

  constructor(message: string, nextAttemptAt: number | null = null) {
    super(message);
    this.name = 'CircuitOpenError';
    this.nextAttemptAt = nextAttemptAt;
  }
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  if (typeof err === 'string') return err;
  if (err === undefined || err === null) return 'Unknown error';
  return String(err);
}

/**
 * Production circuit breaker implementing closed -> open -> half_open -> closed transitions
 * to isolate flapping or failing external market-data upstreams.
 */
export class CircuitBreaker {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly halfOpenMaxAttempts: number;
  private readonly now: () => number;
  private readonly onStateChange?: (
    prev: CircuitState,
    next: CircuitState,
    reason?: string,
  ) => void;

  private state: CircuitState = 'closed';
  private consecutiveFailures = 0;
  private lastError: string | null = null;
  private openedAt: number | null = null;
  private lastFailureAt: number | null = null;
  private halfOpenInFlight = 0;

  constructor(options?: CircuitBreakerOptions) {
    this.failureThreshold = Math.max(1, Math.floor(options?.failureThreshold ?? 5));
    this.cooldownMs = Math.max(1, Math.floor(options?.cooldownMs ?? 30_000));
    this.halfOpenMaxAttempts = Math.max(1, Math.floor(options?.halfOpenMaxAttempts ?? 1));
    this.now = options?.now ?? (() => Date.now());
    this.onStateChange = options?.onStateChange;
  }

  private transition(next: CircuitState, reason?: string): void {
    const prev = this.state;
    if (prev === next) return;
    this.state = next;
    try {
      this.onStateChange?.(prev, next, reason);
    } catch {
      // Never let telemetry callbacks break circuit transitions
    }
  }

  getState(): CircuitState {
    if (this.state === 'open' && this.openedAt !== null) {
      if (this.now() - this.openedAt >= this.cooldownMs) {
        this.halfOpenInFlight = 0;
        this.transition('half_open', 'cooldown_elapsed');
      }
    }
    return this.state;
  }

  canExecute(): boolean {
    const current = this.getState();
    if (current === 'closed') return true;
    if (current === 'open') return false;
    return this.halfOpenInFlight < this.halfOpenMaxAttempts;
  }

  recordSuccess(): void {
    const current = this.getState();
    this.consecutiveFailures = 0;
    this.lastError = null;
    this.openedAt = null;
    this.halfOpenInFlight = 0;
    if (current !== 'closed') {
      this.transition('closed', 'probe_succeeded');
    }
  }

  recordFailure(err?: unknown): void {
    const current = this.getState();
    const message = formatErrorMessage(err);
    const ts = this.now();

    this.lastError = message;
    this.lastFailureAt = ts;
    this.consecutiveFailures += 1;

    if (current === 'half_open') {
      this.halfOpenInFlight = 0;
      this.openedAt = ts;
      this.transition('open', message);
      return;
    }

    if (current === 'closed') {
      if (this.consecutiveFailures >= this.failureThreshold) {
        this.openedAt = ts;
        this.transition('open', message);
      }
      return;
    }

    // Already open: refresh cooldown timer
    this.openedAt = ts;
  }

  async execute<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.canExecute()) {
      const nextAttemptAt = this.openedAt !== null ? this.openedAt + this.cooldownMs : null;
      throw new CircuitOpenError(
        `Circuit breaker is open${this.lastError ? ` (${this.lastError})` : ''}`,
        nextAttemptAt,
      );
    }

    const enteredHalfOpen = this.getState() === 'half_open';
    if (enteredHalfOpen) {
      this.halfOpenInFlight += 1;
    }

    try {
      const result = await fn();
      this.recordSuccess();
      return result;
    } catch (err) {
      this.recordFailure(err);
      throw err;
    } finally {
      if (enteredHalfOpen && this.halfOpenInFlight > 0) {
        this.halfOpenInFlight -= 1;
      }
    }
  }

  getSnapshot(): CircuitBreakerSnapshot {
    const state = this.getState();
    return {
      state,
      consecutiveFailures: this.consecutiveFailures,
      lastError: this.lastError,
      openedAt: this.openedAt,
      lastFailureAt: this.lastFailureAt,
      nextAttemptAt:
        state === 'open' && this.openedAt !== null ? this.openedAt + this.cooldownMs : null,
    };
  }

  reset(): void {
    const prev = this.state;
    this.consecutiveFailures = 0;
    this.lastError = null;
    this.openedAt = null;
    this.lastFailureAt = null;
    this.halfOpenInFlight = 0;
    if (prev !== 'closed') {
      this.transition('closed', 'manual_reset');
    }
  }
}

/**
 * Computes exponential reconnect backoff in milliseconds with bounded symmetric jitter.
 * Never exceeds `maxMs` and always returns at least 1 ms.
 */
export function computeBackoffMs(
  attempt: number,
  baseMs = 1_000,
  maxMs = 60_000,
  jitterRatio = 0.25,
  rng: () => number = Math.random,
): number {
  const safeAttempt = Math.max(0, Math.min(30, Math.floor(Number.isFinite(attempt) ? attempt : 0)));
  const safeBase = Math.max(1, Number.isFinite(baseMs) ? baseMs : 1_000);
  const safeMax = Math.max(safeBase, Number.isFinite(maxMs) ? maxMs : 60_000);
  const safeJitter = Math.max(0, Math.min(0.95, Number.isFinite(jitterRatio) ? jitterRatio : 0.25));

  const exponential = Math.min(safeMax, safeBase * 2 ** safeAttempt);
  const rand = Math.max(0, Math.min(1, rng()));
  const jitterFactor = 1 - safeJitter + rand * (safeJitter * 2);
  const computed = Math.round(exponential * jitterFactor);

  return Math.max(1, Math.min(safeMax, computed));
}
