import { sandboxExecutionSeconds, startTimer } from '../observability/metrics.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker, type ResourceLimits } from 'node:worker_threads';
import type {
  BacktestReport,
  OHLCVBar,
  StrategyAuditIssue,
  StrategyRuleSpec,
  StrategySweepResponse,
} from '../../shared/types.js';
import {
  auditZeroLookahead,
  WORKER_DEFAULT_VM_TIMEOUT_MS,
  WORKER_MAX_CUSTOM_CODE_BYTES,
  WORKER_MAX_SWEEP_COMBINATIONS,
  type SandboxBacktestTask,
  type SandboxErrorCode,
  type SandboxEvalExpressionTask,
  type SandboxSweepTask,
  type SandboxWorkerResponse,
  type SandboxWorkerTask,
  type SweepMetric,
  type ZeroLookaheadAuditInput,
  type ZeroLookaheadAuditResult,
} from './strategyWorker.js';

export {
  auditZeroLookahead,
  type SandboxErrorCode,
  type SweepMetric,
  type ZeroLookaheadAuditInput,
  type ZeroLookaheadAuditResult,
};

// ============================================================================
// Constants & Default Resource Limits
// ============================================================================

export const SANDBOX_RESOURCE_LIMITS: Readonly<Required<Pick<
  ResourceLimits,
  'maxOldGenerationSizeMb' | 'maxYoungGenerationSizeMb' | 'codeRangeSizeMb'
>>> = {
  maxOldGenerationSizeMb: 96,
  maxYoungGenerationSizeMb: 32,
  codeRangeSizeMb: 16,
};

export const DEFAULT_BACKTEST_TIMEOUT_MS = 5_000;
export const DEFAULT_SWEEP_TIMEOUT_MS = 15_000;
export const DEFAULT_SCRIPT_TIMEOUT_MS = 5_000;
export const DEFAULT_VM_TIMEOUT_MS = WORKER_DEFAULT_VM_TIMEOUT_MS;
export const MAX_SANDBOX_BARS = 40_000;
export const MAX_SWEEP_COMBINATIONS = WORKER_MAX_SWEEP_COMBINATIONS;
export const MAX_CUSTOM_SCRIPT_BYTES = WORKER_MAX_CUSTOM_CODE_BYTES;

// ============================================================================
// Typed Sandbox Errors
// ============================================================================

export class SandboxError extends Error {
  readonly code: SandboxErrorCode;
  readonly statusCode: number;
  readonly auditIssues?: StrategyAuditIssue[];

  constructor(
    message: string,
    code: SandboxErrorCode = 'SANDBOX_EXECUTION_ERROR',
    statusCode = 422,
    auditIssues?: StrategyAuditIssue[],
  ) {
    super(message);
    this.name = 'SandboxError';
    this.code = code;
    this.statusCode = statusCode;
    this.auditIssues = auditIssues;
  }
}

export class SandboxTimeoutError extends SandboxError {
  readonly timeoutMs: number;

  constructor(timeoutMs: number, message?: string) {
    super(
      message ?? `Strategy sandbox execution exceeded the ${timeoutMs}ms timeout limit and was terminated.`,
      'SANDBOX_TIMEOUT',
      408,
    );
    this.name = 'SandboxTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

export class SandboxMemoryError extends SandboxError {
  constructor(message = 'Strategy sandbox exceeded memory limits and was terminated cleanly.') {
    super(message, 'SANDBOX_MEMORY_LIMIT', 422);
    this.name = 'SandboxMemoryError';
  }
}

export class SandboxLookaheadError extends SandboxError {
  constructor(message: string, auditIssues: StrategyAuditIssue[]) {
    super(message, 'ZERO_LOOKAHEAD_VIOLATION', 422, auditIssues);
    this.name = 'SandboxLookaheadError';
  }
}

export class SandboxSecurityError extends SandboxError {
  constructor(message: string) {
    super(message, 'SANDBOX_SECURITY_VIOLATION', 422);
    this.name = 'SandboxSecurityError';
  }
}

export class SandboxPayloadError extends SandboxError {
  constructor(message: string) {
    super(message, 'SANDBOX_PAYLOAD_TOO_LARGE', 422);
    this.name = 'SandboxPayloadError';
  }
}

// ============================================================================
// Execution Options & Result Types
// ============================================================================

export interface SandboxBaseOptions {
  /** Wall-clock timeout before worker.terminate() is invoked. */
  timeoutMs?: number;
  /** Per-evaluation V8 node:vm timeout (default: 1000ms). */
  vmTimeoutMs?: number;
  /** Optional stricter V8 resourceLimits (clamped <= SANDBOX_RESOURCE_LIMITS). */
  resourceLimits?: Partial<
    Pick<ResourceLimits, 'maxOldGenerationSizeMb' | 'maxYoungGenerationSizeMb' | 'codeRangeSizeMb'>
  >;
  /** Maximum permitted OHLCV bars (clamped <= MAX_SANDBOX_BARS). */
  maxBars?: number;
}

export interface SandboxedBacktestOptions extends SandboxBaseOptions {
  descriptionForAudit?: string;
  includeStress?: boolean;
  customExpression?: string;
}

export interface SandboxedBacktestResult {
  report: BacktestReport;
  auditIssues: StrategyAuditIssue[];
  zeroLookaheadPassed: boolean;
  durationMs: number;
}

export interface SandboxedSweepOptions extends SandboxBaseOptions {
  metric?: SweepMetric;
  descriptionForAudit?: string;
  maxCombinations?: number;
  stopLossCandidates?: number[];
  takeProfitCandidates?: number[];
}

export interface SandboxedSweepResult {
  sweep: StrategySweepResponse;
  auditIssues: StrategyAuditIssue[];
  zeroLookaheadPassed: boolean;
  combinationsEvaluated: number;
  durationMs: number;
}

export interface SandboxedScriptOptions extends SandboxBaseOptions {
  bars?: OHLCVBar[];
  barIndex?: number;
  params?: Record<string, number | string | boolean | null>;
}

export interface SandboxedScriptResult {
  value: unknown;
  durationMs: number;
}

export interface ResolvedWorkerEntry {
  filePath: string;
  url: URL;
  isTypeScript: boolean;
}

// ============================================================================
// Active Worker Registry (for Clean Shutdown)
// ============================================================================

const activeSandboxWorkers = new Set<Worker>();

export function getActiveSandboxWorkerCount(): number {
  return activeSandboxWorkers.size;
}

/**
 * Terminates all currently executing strategy sandbox workers.
 * Called during graceful SIGTERM/SIGINT server shutdown.
 */
export async function terminateAllSandboxWorkers(): Promise<void> {
  const workers = Array.from(activeSandboxWorkers);
  activeSandboxWorkers.clear();
  await Promise.allSettled(workers.map((w) => w.terminate()));
}

// ============================================================================
// Worker Entry & Loader Resolution (Dev tsx + Compiled dist-server/*.mjs)
// ============================================================================

const VALUE_BEARING_LOADER_FLAGS = new Set([
  '--import',
  '--require',
  '-r',
  '--loader',
  '--experimental-loader',
  '--conditions',
  '-C',
]);

function extractSafeLoaderExecArgv(rawArgv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < rawArgv.length; i += 1) {
    const arg = rawArgv[i];
    if (VALUE_BEARING_LOADER_FLAGS.has(arg)) {
      const nextVal = rawArgv[i + 1];
      if (nextVal !== undefined) {
        out.push(arg, nextVal);
        i += 1;
      }
      continue;
    }
    if (
      arg.startsWith('--import=') ||
      arg.startsWith('--require=') ||
      arg.startsWith('--loader=') ||
      arg.startsWith('--experimental-loader=') ||
      arg.startsWith('--conditions=')
    ) {
      out.push(arg);
    }
  }
  return out;
}

function buildIsolatedWorkerEnv(isTypeScript: boolean): Record<string, string> {
  // Compiled production workers receive a completely empty environment (zero host env vars).
  if (!isTypeScript) {
    return {};
  }
  // Dev/test tsx loader may require only non-secret OS temp/system directories on Windows/Unix.
  // NEVER pass secrets (MASTER_ENCRYPTION_KEY, DATABASE_URL, API keys, etc.).
  const safeDevEnv: Record<string, string> = {
    NODE_ENV: 'sandbox',
  };
  for (const key of ['TEMP', 'TMP', 'TMPDIR', 'SystemRoot', 'LOCALAPPDATA']) {
    const val = process.env[key];
    if (typeof val === 'string' && val.length > 0) {
      safeDevEnv[key] = val;
    }
  }
  return safeDevEnv;
}

/**
 * Resolves the strategyWorker entry file for BOTH compiled production (`dist-server/strategyWorker.mjs`)
 * and development/test TypeScript execution (`server/sandbox/strategyWorker.ts`).
 */
export function resolveSandboxWorkerEntry(): ResolvedWorkerEntry {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates: Array<{ filePath: string; isTypeScript: boolean }> = [
    // Compiled sibling (dist-server/server.mjs -> dist-server/strategyWorker.mjs)
    { filePath: path.join(currentDir, 'strategyWorker.mjs'), isTypeScript: false },
    { filePath: path.join(currentDir, 'strategyWorker.js'), isTypeScript: false },
    // Dev/test sibling (server/sandbox/sandboxRunner.ts -> server/sandbox/strategyWorker.ts)
    { filePath: path.join(currentDir, 'strategyWorker.ts'), isTypeScript: true },
    // Explicit fallbacks from project root
    { filePath: path.resolve(process.cwd(), 'dist-server', 'strategyWorker.mjs'), isTypeScript: false },
    { filePath: path.resolve(process.cwd(), 'server', 'sandbox', 'strategyWorker.ts'), isTypeScript: true },
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate.filePath)) {
      return {
        filePath: candidate.filePath,
        url: pathToFileURL(candidate.filePath),
        isTypeScript: candidate.isTypeScript,
      };
    }
  }

  throw new SandboxError(
    `Unable to locate strategyWorker module in ${currentDir} or dist-server/.`,
    'SANDBOX_EXECUTION_ERROR',
    500,
  );
}

function clampResourceLimits(
  override?: SandboxBaseOptions['resourceLimits'],
): ResourceLimits {
  const clamp = (val: number | undefined, maxVal: number): number => {
    if (val === undefined || !Number.isFinite(val) || val <= 0) return maxVal;
    return Math.max(4, Math.min(maxVal, Math.floor(val)));
  };
  return {
    maxOldGenerationSizeMb: clamp(
      override?.maxOldGenerationSizeMb,
      SANDBOX_RESOURCE_LIMITS.maxOldGenerationSizeMb,
    ),
    maxYoungGenerationSizeMb: clamp(
      override?.maxYoungGenerationSizeMb,
      SANDBOX_RESOURCE_LIMITS.maxYoungGenerationSizeMb,
    ),
    codeRangeSizeMb: clamp(
      override?.codeRangeSizeMb,
      SANDBOX_RESOURCE_LIMITS.codeRangeSizeMb,
    ),
  };
}

function isOutOfMemoryError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = 'code' in err ? String((err as { code?: unknown }).code ?? '') : '';
  const msg = err instanceof Error ? err.message : String(err);
  return (
    code === 'ERR_WORKER_OUT_OF_MEMORY' ||
    /heap out of memory|reaching memory limit|allocation failed|out of memory/i.test(msg)
  );
}

function mapWorkerFailureToError(
  response: Extract<SandboxWorkerResponse, { ok: false }>,
  timeoutMs: number,
): SandboxError {
  switch (response.code) {
    case 'ZERO_LOOKAHEAD_VIOLATION':
      return new SandboxLookaheadError(response.message, response.auditIssues ?? []);
    case 'SANDBOX_TIMEOUT':
      return new SandboxTimeoutError(timeoutMs, response.message);
    case 'SANDBOX_MEMORY_LIMIT':
      return new SandboxMemoryError(response.message);
    case 'SANDBOX_SECURITY_VIOLATION':
      return new SandboxSecurityError(response.message);
    case 'SANDBOX_PAYLOAD_TOO_LARGE':
      return new SandboxPayloadError(response.message);
    default:
      return new SandboxError(response.message, response.code, 422, response.auditIssues);
  }
}

// ============================================================================
// Core Isolated Worker Dispatcher
// ============================================================================

async function dispatchWorkerTask<T extends SandboxWorkerResponse>(
  task: SandboxWorkerTask,
  timeoutMs: number,
  resourceLimitsOverride?: SandboxBaseOptions['resourceLimits'],
): Promise<Extract<T, { ok: true }>> {
  const elapsed = startTimer();
  try {
    const res = await dispatchWorkerTaskInner<T>(task, timeoutMs, resourceLimitsOverride);
    sandboxExecutionSeconds.observe(elapsed(), { kind: task.kind, outcome: 'ok' });
    return res;
  } catch (err) {
    sandboxExecutionSeconds.observe(elapsed(), {
      kind: task.kind,
      outcome: err instanceof SandboxTimeoutError ? 'timeout' : 'error',
    });
    throw err;
  }
}

async function dispatchWorkerTaskInner<T extends SandboxWorkerResponse>(
  task: SandboxWorkerTask,
  timeoutMs: number,
  resourceLimitsOverride?: SandboxBaseOptions['resourceLimits'],
): Promise<Extract<T, { ok: true }>> {
  const safeTimeoutMs = Math.max(100, Math.min(60_000, Math.floor(timeoutMs)));
  const entry = resolveSandboxWorkerEntry();
  const resourceLimits = clampResourceLimits(resourceLimitsOverride);
  const execArgv = entry.isTypeScript ? extractSafeLoaderExecArgv(process.execArgv) : [];
  const env = buildIsolatedWorkerEnv(entry.isTypeScript);

  return new Promise<Extract<T, { ok: true }>>((resolve, reject) => {
    let settled = false;
    let worker: Worker;

    try {
      worker = new Worker(entry.url, {
        workerData: task,
        resourceLimits,
        execArgv,
        env,
      });
    } catch (spawnErr) {
      reject(
        new SandboxError(
          `Failed to spawn strategy sandbox worker: ${spawnErr instanceof Error ? spawnErr.message : String(spawnErr)}`,
          'SANDBOX_EXECUTION_ERROR',
          500,
        ),
      );
      return;
    }

    activeSandboxWorkers.add(worker);

    const cleanup = (shouldTerminate: boolean) => {
      clearTimeout(timer);
      activeSandboxWorkers.delete(worker);
      if (shouldTerminate) {
        void worker.terminate().catch(() => {
          // Worker already exited
        });
      }
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup(true);
      reject(new SandboxTimeoutError(safeTimeoutMs));
    }, safeTimeoutMs);
    timer.unref?.();

    worker.once('message', (msg: SandboxWorkerResponse) => {
      if (settled) return;
      settled = true;
      cleanup(true);
      if (!msg || typeof msg !== 'object') {
        reject(new SandboxError('Sandbox worker returned malformed response.', 'SANDBOX_EXECUTION_ERROR', 500));
        return;
      }
      if (!msg.ok) {
        reject(mapWorkerFailureToError(msg, safeTimeoutMs));
        return;
      }
      resolve(msg as Extract<T, { ok: true }>);
    });

    worker.once('error', (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup(true);
      if (isOutOfMemoryError(err)) {
        reject(
          new SandboxMemoryError(
            `Strategy sandbox terminated due to reaching V8 memory limit (${err.message}).`,
          ),
        );
        return;
      }
      reject(
        new SandboxError(
          `Strategy sandbox worker error: ${err.message}`,
          'SANDBOX_EXECUTION_ERROR',
          422,
        ),
      );
    });

    worker.once('exit', (exitCode) => {
      if (settled) {
        activeSandboxWorkers.delete(worker);
        return;
      }
      settled = true;
      cleanup(false);
      if (exitCode !== 0) {
        // Abnormal non-zero exit without a prior message typically indicates V8 OOM or fatal isolate abort
        reject(
          new SandboxMemoryError(
            `Strategy sandbox worker terminated abnormally (exit code ${exitCode}), likely due to memory or resource exhaustion.`,
          ),
        );
        return;
      }
      reject(
        new SandboxError(
          'Strategy sandbox worker exited without returning a result.',
          'SANDBOX_EXECUTION_ERROR',
          500,
        ),
      );
    });
  });
}

// ============================================================================
// Payload Validation Guards (Run before spawning Worker)
// ============================================================================

function assertBarsWithinCap(bars: OHLCVBar[], maxBarsOverride?: number): void {
  if (!Array.isArray(bars)) {
    throw new SandboxPayloadError('OHLCV bars payload must be an array.');
  }
  const effectiveMax = Math.max(
    1,
    Math.min(MAX_SANDBOX_BARS, maxBarsOverride ?? MAX_SANDBOX_BARS),
  );
  if (bars.length > effectiveMax) {
    throw new SandboxPayloadError(
      `OHLCV payload (${bars.length} bars) exceeds maximum sandbox limit of ${effectiveMax} bars.`,
    );
  }
}

function assertValidSpecObject(spec: StrategyRuleSpec): void {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new SandboxPayloadError('Compiled StrategyRuleSpec object is required.');
  }
}

// ============================================================================
// Public Sandboxed Execution APIs
// ============================================================================

/**
 * Executes a zero-lookahead StrategyRuleSpec backtest inside an isolated
 * `node:worker_threads` worker with V8 `resourceLimits` and strict wall-clock timeout.
 */
export async function runSandboxedBacktest(
  bars: OHLCVBar[],
  spec: StrategyRuleSpec,
  options?: SandboxedBacktestOptions,
): Promise<SandboxedBacktestResult> {
  assertValidSpecObject(spec);
  assertBarsWithinCap(bars, options?.maxBars);

  if (
    options?.customExpression !== undefined &&
    Buffer.byteLength(options.customExpression, 'utf8') > MAX_CUSTOM_SCRIPT_BYTES
  ) {
    throw new SandboxPayloadError(
      `Custom expression exceeds maximum size of ${MAX_CUSTOM_SCRIPT_BYTES} bytes.`,
    );
  }

  const timeoutMs = options?.timeoutMs ?? DEFAULT_BACKTEST_TIMEOUT_MS;
  const task: SandboxBacktestTask = {
    kind: 'backtest',
    bars,
    spec,
    descriptionForAudit: options?.descriptionForAudit,
    includeStress: options?.includeStress,
    customExpression: options?.customExpression,
    vmTimeoutMs: options?.vmTimeoutMs ?? DEFAULT_VM_TIMEOUT_MS,
  };

  const result = await dispatchWorkerTask<
    Extract<SandboxWorkerResponse, { ok: true; kind: 'backtest' }> | Extract<SandboxWorkerResponse, { ok: false }>
  >(task, timeoutMs, options?.resourceLimits);

  return {
    report: result.report,
    auditIssues: result.auditIssues,
    zeroLookaheadPassed: result.zeroLookaheadPassed,
    durationMs: result.durationMs,
  };
}

/**
 * Executes a zero-lookahead parameter grid sweep inside an isolated
 * `node:worker_threads` worker with V8 `resourceLimits`, combination cap <= 250,
 * and strict wall-clock timeout (default 15,000ms).
 */
export async function runSandboxedSweep(
  bars: OHLCVBar[],
  spec: StrategyRuleSpec,
  options?: SandboxedSweepOptions,
): Promise<SandboxedSweepResult> {
  assertValidSpecObject(spec);
  assertBarsWithinCap(bars, options?.maxBars);

  const maxCombinations = Math.max(
    1,
    Math.min(MAX_SWEEP_COMBINATIONS, options?.maxCombinations ?? MAX_SWEEP_COMBINATIONS),
  );

  if (
    Array.isArray(options?.stopLossCandidates) &&
    Array.isArray(options?.takeProfitCandidates)
  ) {
    const requestedCombos =
      options.stopLossCandidates.length * options.takeProfitCandidates.length;
    if (requestedCombos > maxCombinations) {
      throw new SandboxPayloadError(
        `Sweep grid (${requestedCombos} combinations) exceeds maximum allowed limit of ${maxCombinations} combinations.`,
      );
    }
  }

  const timeoutMs = options?.timeoutMs ?? DEFAULT_SWEEP_TIMEOUT_MS;
  const task: SandboxSweepTask = {
    kind: 'sweep',
    bars,
    spec,
    metric: options?.metric ?? 'sharpeRatio',
    descriptionForAudit: options?.descriptionForAudit,
    maxCombinations,
    stopLossCandidates: options?.stopLossCandidates,
    takeProfitCandidates: options?.takeProfitCandidates,
  };

  const result = await dispatchWorkerTask<
    Extract<SandboxWorkerResponse, { ok: true; kind: 'sweep' }> | Extract<SandboxWorkerResponse, { ok: false }>
  >(task, timeoutMs, options?.resourceLimits);

  return {
    sweep: result.sweep,
    auditIssues: result.auditIssues,
    zeroLookaheadPassed: result.zeroLookaheadPassed,
    combinationsEvaluated: result.combinationsEvaluated,
    durationMs: result.durationMs,
  };
}

/**
 * Evaluates a custom strategy script / expression inside an isolated `node:worker_threads`
 * worker AND a locked-down `node:vm` context with zero host globals, zero lookahead,
 * V8 heap `resourceLimits`, VM execution timeout, and wall-clock `worker.terminate()`.
 */
export async function runSandboxedScript(
  code: string,
  options?: SandboxedScriptOptions,
): Promise<SandboxedScriptResult> {
  if (typeof code !== 'string' || !code.trim()) {
    throw new SandboxPayloadError('Script code must be a non-empty string.');
  }
  if (Buffer.byteLength(code, 'utf8') > MAX_CUSTOM_SCRIPT_BYTES) {
    throw new SandboxPayloadError(
      `Script code exceeds maximum size of ${MAX_CUSTOM_SCRIPT_BYTES} bytes.`,
    );
  }
  if (options?.bars !== undefined) {
    assertBarsWithinCap(options.bars, options.maxBars);
  }

  const timeoutMs = options?.timeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS;
  const task: SandboxEvalExpressionTask = {
    kind: 'eval_expression',
    code,
    bars: options?.bars,
    barIndex: options?.barIndex,
    params: options?.params,
    vmTimeoutMs: options?.vmTimeoutMs ?? DEFAULT_VM_TIMEOUT_MS,
  };

  const result = await dispatchWorkerTask<
    Extract<SandboxWorkerResponse, { ok: true; kind: 'eval_expression' }> | Extract<SandboxWorkerResponse, { ok: false }>
  >(task, timeoutMs, options?.resourceLimits);

  return {
    value: result.value,
    durationMs: result.durationMs,
  };
}
