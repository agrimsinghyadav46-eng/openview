import vm from 'node:vm';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { runParameterSweep, runStrategyBacktest } from '../../shared/strategyEngine.js';
import type {
  BacktestReport,
  OHLCVBar,
  RuleCondition,
  RuleGroup,
  RuleOperand,
  StrategyAuditIssue,
  StrategyRuleSpec,
  StrategySweepItem,
  StrategySweepResponse,
} from '../../shared/types.js';

// ============================================================================
// Sandbox Worker Protocol & Constants
// ============================================================================

export type SandboxErrorCode =
  | 'ZERO_LOOKAHEAD_VIOLATION'
  | 'SANDBOX_TIMEOUT'
  | 'SANDBOX_MEMORY_LIMIT'
  | 'SANDBOX_SECURITY_VIOLATION'
  | 'SANDBOX_PAYLOAD_TOO_LARGE'
  | 'SANDBOX_EXECUTION_ERROR';

export type SweepMetric =
  | 'sharpeRatio'
  | 'netProfitPercent'
  | 'profitFactor'
  | 'maxDrawdownPercent';

export interface SandboxBacktestTask {
  kind: 'backtest';
  bars: OHLCVBar[];
  spec: StrategyRuleSpec;
  descriptionForAudit?: string;
  includeStress?: boolean;
  customExpression?: string;
  vmTimeoutMs?: number;
}

export interface SandboxSweepTask {
  kind: 'sweep';
  bars: OHLCVBar[];
  spec: StrategyRuleSpec;
  metric?: SweepMetric;
  descriptionForAudit?: string;
  maxCombinations?: number;
  stopLossCandidates?: number[];
  takeProfitCandidates?: number[];
}

export interface SandboxEvalExpressionTask {
  kind: 'eval_expression';
  code: string;
  bars?: OHLCVBar[];
  barIndex?: number;
  params?: Record<string, number | string | boolean | null>;
  vmTimeoutMs?: number;
}

export type SandboxWorkerTask =
  | SandboxBacktestTask
  | SandboxSweepTask
  | SandboxEvalExpressionTask;

export type SandboxWorkerResponse =
  | {
      ok: true;
      kind: 'backtest';
      report: BacktestReport;
      auditIssues: StrategyAuditIssue[];
      zeroLookaheadPassed: boolean;
      durationMs: number;
    }
  | {
      ok: true;
      kind: 'sweep';
      sweep: StrategySweepResponse;
      auditIssues: StrategyAuditIssue[];
      zeroLookaheadPassed: boolean;
      combinationsEvaluated: number;
      durationMs: number;
    }
  | {
      ok: true;
      kind: 'eval_expression';
      value: unknown;
      durationMs: number;
    }
  | {
      ok: false;
      code: SandboxErrorCode;
      message: string;
      auditIssues?: StrategyAuditIssue[];
    };

export interface ZeroLookaheadAuditInput {
  spec?: StrategyRuleSpec;
  description?: string;
  customCode?: string;
  bars?: OHLCVBar[];
  requireEntryRules?: boolean;
  requirePositiveStopLoss?: boolean;
}

export interface ZeroLookaheadAuditResult {
  passed: boolean;
  issues: StrategyAuditIssue[];
  criticalIssues: StrategyAuditIssue[];
}

export const WORKER_DEFAULT_VM_TIMEOUT_MS = 1_000;
export const WORKER_MAX_CUSTOM_CODE_BYTES = 32_768;
export const WORKER_MAX_SWEEP_COMBINATIONS = 250;
const MAX_VM_HISTORY_WINDOW = 250;
const MAX_RETURN_JSON_BYTES = 262_144;

const ALLOWED_PRICE_FIELDS = new Set(['open', 'high', 'low', 'close', 'volume']);

const ALLOWED_INDICATORS = new Set([
  'sma',
  'ema',
  'rsi',
  'macd_line',
  'macd_signal',
  'macd_hist',
  'bb_upper',
  'bb_middle',
  'bb_lower',
  'vwap',
  'atr',
  'highest_high',
  'lowest_low',
  'adx',
  'di_plus',
  'di_minus',
  'supertrend',
  'supertrend_dir',
  'stoch_k',
  'stoch_d',
  'volume_sma',
  'volume_ratio',
  'prev_high',
  'prev_low',
  'prev_close',
]);

const ALLOWED_PATTERNS = new Set([
  'bullish_engulfing',
  'bearish_engulfing',
  'hammer',
  'shooting_star',
  'doji',
  'inside_bar',
  'breakout_high',
  'breakdown_low',
]);

const TEXT_LOOKAHEAD_PATTERN =
  /\b(next\s+bar|tomorrow(?:'?s)?|future\s+(?:high|low|close|open|price|bar)|look\s*-?\s*ahead|peek\s+ahead|after\s+tomorrow)\b/i;

const CODE_LOOKAHEAD_PATTERN =
  /(?:\bbars\s*\[\s*[^\]\n]*\+\s*[1-9]\d*\s*\]|\b(?:nextBar|futureBar|futureClose|futureHigh|futureLow|futureOpen|tomorrow|lookahead|peekAhead)\b|\.shift\s*\(\s*-\d+)/i;

const FORBIDDEN_CODE_SYNTAX_PATTERN = /\bimport\s*\(/;

// ============================================================================
// Zero-Lookahead Auditor (Always runs FIRST inside the sandbox worker)
// ============================================================================

function formatOperandForAudit(op: RuleOperand): string {
  if (op.kind === 'number') return String(op.value);
  if (op.kind === 'price') return `bar.${op.field}`;
  if (op.kind === 'pattern') return `Pattern(${op.pattern}:${op.lookback ?? 20})`;
  return `Ind(${op.indicator}:${op.period ?? ''}:${op.fast ?? ''}:${op.slow ?? ''}:${op.signal ?? ''})`;
}

function checkConstantBoundContradiction(group: RuleGroup | undefined): string | null {
  if (!group || group.combinator !== 'AND' || group.conditions.length < 2) {
    return null;
  }
  const byInd = new Map<string, { min: number; max: number }>();
  for (const cond of group.conditions) {
    if (cond.left.kind !== 'indicator' || cond.right.kind !== 'number') continue;
    const key = formatOperandForAudit(cond.left);
    const val = cond.right.value;
    const cur = byInd.get(key) ?? { min: -Infinity, max: Infinity };
    if (cond.operator === '>' || cond.operator === '>=') {
      cur.min = Math.max(cur.min, val);
    } else if (cond.operator === '<' || cond.operator === '<=') {
      cur.max = Math.min(cur.max, val);
    }
    byInd.set(key, cur);
    if (cur.min >= cur.max) {
      return `${key} cannot simultaneously satisfy >= ${cur.min} and <= ${cur.max}`;
    }
  }
  return null;
}

function inspectOperandForLookahead(
  operand: RuleOperand | undefined,
  location: string,
  issues: StrategyAuditIssue[],
): void {
  if (!operand || typeof operand !== 'object') {
    issues.push({
      id: `audit-invalid-operand-${location}`,
      severity: 'critical',
      code: 'INVALID_OPERAND',
      rule: 'Zero-Lookahead Structural Contract',
      explanation: `Missing or malformed rule operand at ${location}.`,
      suggestedFix: 'Provide valid price, indicator, pattern, or numeric operands.',
    });
    return;
  }

  const raw = operand as unknown as Record<string, unknown>;
  const hasFutureProp =
    (typeof raw.shift === 'number' && raw.shift < 0) ||
    (typeof raw.offset === 'number' && raw.offset > 0) ||
    (typeof raw.futureOffset === 'number' && raw.futureOffset !== 0) ||
    raw.lookahead === true ||
    raw.future === true;

  if (hasFutureProp) {
    issues.push({
      id: `audit-future-shift-${location}`,
      severity: 'critical',
      code: 'LOOKAHEAD_BIAS',
      rule: 'Zero-Lookahead Execution Contract',
      explanation: `Operand at ${location} specifies a future bar shift/offset.`,
      suggestedFix: 'Remove negative shift or future lookahead parameters.',
    });
  }

  if (operand.kind === 'price') {
    if (!ALLOWED_PRICE_FIELDS.has(operand.field)) {
      issues.push({
        id: `audit-price-field-${location}`,
        severity: 'critical',
        code: 'INVALID_OPERAND',
        rule: 'Zero-Lookahead Structural Contract',
        explanation: `Unsupported price field "${String(operand.field)}" at ${location}.`,
        suggestedFix: 'Use one of open, high, low, close, or volume.',
      });
    }
    return;
  }

  if (operand.kind === 'number') {
    if (typeof operand.value !== 'number' || !Number.isFinite(operand.value)) {
      issues.push({
        id: `audit-number-${location}`,
        severity: 'critical',
        code: 'INVALID_OPERAND',
        rule: 'Deterministic Numeric Operand',
        explanation: `Non-finite numeric value at ${location}.`,
        suggestedFix: 'Provide finite numeric thresholds.',
      });
    }
    return;
  }

  if (operand.kind === 'pattern') {
    if (!ALLOWED_PATTERNS.has(operand.pattern)) {
      issues.push({
        id: `audit-pattern-${location}`,
        severity: 'critical',
        code: 'INVALID_OPERAND',
        rule: 'Zero-Lookahead Pattern Contract',
        explanation: `Unsupported candlestick pattern "${String(operand.pattern)}" at ${location}.`,
        suggestedFix: 'Use a supported zero-lookahead pattern.',
      });
    }
    if (
      operand.lookback !== undefined &&
      (!Number.isFinite(operand.lookback) || operand.lookback < 1 || operand.lookback > 500)
    ) {
      issues.push({
        id: `audit-pattern-lookback-${location}`,
        severity: 'critical',
        code: 'LOOKAHEAD_BIAS',
        rule: 'Zero-Lookahead Historical Lookback Bounds',
        explanation: `Invalid pattern lookback (${String(operand.lookback)}) at ${location}.`,
        suggestedFix: 'Use a positive historical lookback between 1 and 500 bars.',
      });
    }
    return;
  }

  if (operand.kind === 'indicator') {
    if (!ALLOWED_INDICATORS.has(operand.indicator)) {
      issues.push({
        id: `audit-indicator-${location}`,
        severity: 'critical',
        code: 'INVALID_OPERAND',
        rule: 'Zero-Lookahead Indicator Allowlist',
        explanation: `Unsupported indicator "${String(operand.indicator)}" at ${location}.`,
        suggestedFix: 'Use only approved causal historical indicators.',
      });
    }
    const numericFields: Array<[string, number | undefined]> = [
      ['period', operand.period],
      ['fast', operand.fast],
      ['slow', operand.slow],
      ['signal', operand.signal],
      ['stdDev', operand.stdDev],
      ['multiplier', operand.multiplier],
    ];
    for (const [fieldName, val] of numericFields) {
      if (val !== undefined && (!Number.isFinite(val) || val <= 0 || val > 2000)) {
        issues.push({
          id: `audit-ind-param-${location}-${fieldName}`,
          severity: 'critical',
          code: 'LOOKAHEAD_BIAS',
          rule: 'Causal Indicator Parameter Bounds',
          explanation: `Indicator ${operand.indicator} has invalid ${fieldName}=${String(val)} at ${location}.`,
          suggestedFix: 'Use strictly positive historical periods (1..2000).',
        });
      }
    }
    return;
  }

  issues.push({
    id: `audit-operand-kind-${location}`,
    severity: 'critical',
    code: 'INVALID_OPERAND',
    rule: 'Zero-Lookahead Structural Contract',
    explanation: `Unknown operand kind at ${location}.`,
    suggestedFix: 'Use price, indicator, pattern, or number operands.',
  });
}

function inspectRuleGroup(
  group: RuleGroup | undefined,
  groupName: string,
  issues: StrategyAuditIssue[],
): void {
  if (!group) return;
  if (!Array.isArray(group.conditions)) return;
  for (let idx = 0; idx < group.conditions.length; idx += 1) {
    const cond: RuleCondition = group.conditions[idx];
    const loc = `${groupName}[${idx}]`;
    const rawCond = cond as unknown as Record<string, unknown>;
    if (
      (typeof rawCond.shift === 'number' && rawCond.shift < 0) ||
      (typeof rawCond.offset === 'number' && rawCond.offset > 0) ||
      rawCond.lookahead === true
    ) {
      issues.push({
        id: `audit-cond-future-${loc}`,
        severity: 'critical',
        code: 'LOOKAHEAD_BIAS',
        rule: 'Zero-Lookahead Execution Contract',
        explanation: `Condition at ${loc} contains future-bar shift/lookahead metadata.`,
        suggestedFix: 'Evaluate conditions solely on closed bar[i] and historical bars.',
      });
    }
    if (typeof cond.label === 'string') {
      const sanitizedLabel = cond.label
        .toLowerCase()
        .replace(/\b(?:anti|zero|no|non|without)[\s-]+look[\s-]*ahead\b/gi, '');
      const m = sanitizedLabel.match(TEXT_LOOKAHEAD_PATTERN);
      if (m) {
        issues.push({
          id: `audit-cond-label-${loc}`,
          severity: 'critical',
          code: 'LOOKAHEAD_BIAS',
          rule: 'Zero-Lookahead Execution Contract',
          explanation: `Condition label "${cond.label}" references future data ("${m[0]}").`,
          suggestedFix: 'Remove future-bar references from condition definitions.',
        });
      }
    }
    inspectOperandForLookahead(cond.left, `${loc}.left`, issues);
    inspectOperandForLookahead(cond.right, `${loc}.right`, issues);
  }
}

/**
 * Mandatory zero-lookahead & structural integrity auditor.
 * Runs inside the isolated worker BEFORE any backtest, sweep, or VM script execution.
 */
export function auditZeroLookahead(input: ZeroLookaheadAuditInput): ZeroLookaheadAuditResult {
  const issues: StrategyAuditIssue[] = [];

  // 1. Audit plain-English description / Master Prompt text
  const textCandidates = [
    input.description,
    input.spec?.summary,
    input.spec?.name,
  ].filter((t): t is string => typeof t === 'string' && t.trim().length > 0);

  for (const rawText of textCandidates) {
    const textToAudit = rawText.startsWith('# MASTER STRATEGY PROMPT')
      ? rawText.split(/\r?\n## 5\./)[0]
      : rawText;
    const sanitized = textToAudit
      .toLowerCase()
      .replace(/\b(?:anti|zero|no|non|without)[\s-]+look[\s-]*ahead\b/gi, '');
    const match = sanitized.match(TEXT_LOOKAHEAD_PATTERN);
    if (match) {
      issues.push({
        id: 'audit-lookahead',
        severity: 'critical',
        code: 'LOOKAHEAD_BIAS',
        rule: 'Zero-Lookahead Execution Contract',
        explanation: `Detected future-bar reference ("${match[0]}"). Strategies may only read closed bar[i] and historical lookbacks; fills occur on bar[i+1] open or confirmed bar[i] close.`,
        suggestedFix:
          'Rewrite entry/exit conditions using confirmed close[i] or prior bar[i-1] data (no future bar values).',
      });
      break;
    }
  }

  // 2. Audit custom script / expression for lookahead references
  if (typeof input.customCode === 'string' && input.customCode.trim().length > 0) {
    const codeMatch = input.customCode.match(CODE_LOOKAHEAD_PATTERN);
    if (codeMatch) {
      issues.push({
        id: 'audit-code-lookahead',
        severity: 'critical',
        code: 'LOOKAHEAD_BIAS',
        rule: 'Zero-Lookahead Custom Script Contract',
        explanation: `Custom strategy expression attempts future-bar access ("${codeMatch[0]}").`,
        suggestedFix: 'Reference only bar, prevBar, or historical slices up to barIndex.',
      });
    }
  }

  // 3. Structural audit of StrategyRuleSpec
  if (input.spec) {
    const spec = input.spec;
    inspectRuleGroup(spec.entryLong, 'entryLong', issues);
    inspectRuleGroup(spec.entryLongAlt, 'entryLongAlt', issues);
    inspectRuleGroup(spec.exitLong, 'exitLong', issues);
    inspectRuleGroup(spec.entryShort, 'entryShort', issues);
    inspectRuleGroup(spec.exitShort, 'exitShort', issues);

    const requireEntry = input.requireEntryRules ?? !input.customCode;
    if (requireEntry) {
      const hasLongEntry = (spec.entryLong?.conditions?.length ?? 0) > 0;
      const hasShortEntry = (spec.entryShort?.conditions?.length ?? 0) > 0;
      if (!hasLongEntry && !hasShortEntry) {
        issues.push({
          id: 'audit-no-entry',
          severity: 'critical',
          code: 'NO_ENTRY_RULES',
          rule: 'Mandatory Quantitative Entry Trigger',
          explanation:
            'Could not compile any deterministic entry condition from the strategy specification.',
          suggestedFix:
            'Specify explicit indicator or price conditions such as "EMA 9 crosses above EMA 21 and RSI < 65".',
        });
      }
    }

    const longContra = checkConstantBoundContradiction(spec.entryLong);
    if (longContra) {
      issues.push({
        id: 'audit-contra-long',
        severity: 'critical',
        code: 'CONTRADICTORY_CONDITIONS',
        rule: 'Logical Consistency Check',
        explanation: `Impossible long entry constraint: ${longContra}.`,
        suggestedFix: 'Relax or separate mutually exclusive bounds using OR logic.',
      });
    }
    const shortContra = checkConstantBoundContradiction(spec.entryShort);
    if (shortContra) {
      issues.push({
        id: 'audit-contra-short',
        severity: 'critical',
        code: 'CONTRADICTORY_CONDITIONS',
        rule: 'Logical Consistency Check',
        explanation: `Impossible short entry constraint: ${shortContra}.`,
        suggestedFix: 'Separate mutually exclusive bounds on short entry conditions.',
      });
    }

    const requireSl = input.requirePositiveStopLoss ?? true;
    if (requireSl && (!spec.risk || typeof spec.risk.stopLossPct !== 'number' || spec.risk.stopLossPct <= 0)) {
      issues.push({
        id: 'audit-invalid-sl',
        severity: 'critical',
        code: 'INVALID_STOP_LOSS',
        rule: 'Mandatory Capital Preservation Stop',
        explanation: 'Stop-Loss percentage must be strictly > 0% for automated execution.',
        suggestedFix: 'Set Stop-Loss between 0.5% and 10% (e.g., 2.0%).',
      });
    }
  }

  // 4. Verify OHLCV time ordering (monotonic timestamps prevent time-travel lookahead)
  if (Array.isArray(input.bars) && input.bars.length > 0) {
    for (let i = 0; i < input.bars.length; i += 1) {
      const b = input.bars[i];
      if (
        !b ||
        !Number.isFinite(b.time) ||
        !Number.isFinite(b.open) ||
        !Number.isFinite(b.high) ||
        !Number.isFinite(b.low) ||
        !Number.isFinite(b.close) ||
        !Number.isFinite(b.volume)
      ) {
        issues.push({
          id: 'audit-invalid-bar',
          severity: 'critical',
          code: 'INVALID_BAR_DATA',
          rule: 'Deterministic OHLCV Integrity',
          explanation: `OHLCV bar at index ${i} contains non-finite numeric fields.`,
          suggestedFix: 'Supply clean numeric OHLCV candles.',
        });
        break;
      }
      if (i > 0 && b.time < input.bars[i - 1].time) {
        issues.push({
          id: 'audit-bar-order',
          severity: 'critical',
          code: 'LOOKAHEAD_BIAS',
          rule: 'Monotonic Bar Ordering Contract',
          explanation: `OHLCV timestamps are out of chronological order at index ${i} (${b.time} < ${input.bars[i - 1].time}).`,
          suggestedFix: 'Sort OHLCV bars ascending by UTC timestamp prior to backtesting.',
        });
        break;
      }
    }
  }

  const criticalIssues = issues.filter((i) => i.severity === 'critical');
  return {
    passed: criticalIssues.length === 0,
    issues,
    criticalIssues,
  };
}

// ============================================================================
// Locked-Down node:vm Evaluator (Zero Host Capabilities / Zero Prototype Leaks)
// ============================================================================

export interface VmEvaluationSnapshot {
  bar: OHLCVBar | null;
  prevBar: OHLCVBar | null;
  history: OHLCVBar[];
  barIndex: number;
  params: Record<string, number | string | boolean | null>;
  indicators: Record<string, number | null>;
}

class VmSandboxFailure extends Error {
  readonly code: SandboxErrorCode;

  constructor(code: SandboxErrorCode, message: string) {
    super(message);
    this.name = 'VmSandboxFailure';
    this.code = code;
  }
}

const VM_BOOTSTRAP_SOURCE = `(function () {
  'use strict';
  const _parse = JSON.parse;
  const _stringify = JSON.stringify;
  const _freeze = Object.freeze;
  const _keys = Object.keys;
  const _isArray = Array.isArray;
  const _defineProperty = Object.defineProperty;

  function deepFreeze(val) {
    if (val === null || typeof val !== 'object') return val;
    if (_isArray(val)) {
      for (let i = 0; i < val.length; i += 1) {
        deepFreeze(val[i]);
      }
    } else {
      const ks = _keys(val);
      for (let i = 0; i < ks.length; i += 1) {
        deepFreeze(val[ks[i]]);
      }
    }
    return _freeze(val);
  }

  const root = globalThis;
  const blockedGlobals = [
    'globalThis',
    'process',
    'require',
    'module',
    'exports',
    '__dirname',
    '__filename',
    'Buffer',
    'fetch',
    'http',
    'https',
    'net',
    'fs',
    'child_process',
    'global',
    'setTimeout',
    'setInterval',
    'setImmediate',
    'clearTimeout',
    'clearInterval',
    'clearImmediate',
    'queueMicrotask',
    'WebAssembly',
    'SharedArrayBuffer',
    'Atomics',
    'eval',
    'Function',
  ];

  for (let i = 0; i < blockedGlobals.length; i += 1) {
    try {
      _defineProperty(root, blockedGlobals[i], {
        value: undefined,
        writable: false,
        configurable: false,
        enumerable: false,
      });
    } catch {
      // Ignore non-configurable built-ins if present
    }
  }

  return {
    inject(rawJson) {
      const parsed = _parse(rawJson);
      const frozen = deepFreeze(parsed);
      _defineProperty(root, 'bar', { value: frozen.bar, writable: false, configurable: false });
      _defineProperty(root, 'prevBar', { value: frozen.prevBar, writable: false, configurable: false });
      _defineProperty(root, 'history', { value: frozen.history, writable: false, configurable: false });
      _defineProperty(root, 'barIndex', { value: frozen.barIndex, writable: false, configurable: false });
      _defineProperty(root, 'params', { value: frozen.params, writable: false, configurable: false });
      _defineProperty(root, 'indicators', { value: frozen.indicators, writable: false, configurable: false });
      return frozen;
    },
    serializeResult(val) {
      if (val === undefined) return 'null';
      if (typeof val === 'number' && !Number.isFinite(val)) return 'null';
      if (typeof val === 'function' || typeof val === 'symbol' || typeof val === 'bigint') {
        throw new TypeError('Sandbox expression must return a JSON-serializable primitive or plain object.');
      }
      const out = _stringify(val);
      return out === undefined ? 'null' : out;
    },
  };
})()`;

const BLOCKED_GLOBAL_ACCESS_PATTERN =
  /\b(?:process|require|fetch|Buffer|globalThis|fs|http|https|net|child_process|WebAssembly|SharedArrayBuffer|Atomics|eval|Function)\b/;

function classifyVmError(err: unknown, sourceCode?: string): VmSandboxFailure {
  if (err instanceof VmSandboxFailure) return err;

  const name = err instanceof Error ? err.name : '';
  const code =
    err && typeof err === 'object' && 'code' in err
      ? String((err as { code?: unknown }).code ?? '')
      : '';
  const message = err instanceof Error ? err.message : String(err);

  if (
    code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' ||
    /script execution timed out/i.test(message)
  ) {
    return new VmSandboxFailure(
      'SANDBOX_TIMEOUT',
      `Sandboxed script exceeded execution time limit (${message}).`,
    );
  }

  if (
    /out of memory|allocation failed|invalid array length|invalid string length|array buffer allocation failed|call stack size exceeded/i.test(
      message,
    )
  ) {
    return new VmSandboxFailure(
      'SANDBOX_MEMORY_LIMIT',
      `Sandboxed script exceeded memory bounds (${message}).`,
    );
  }

  const referencesBlockedGlobal =
    typeof sourceCode === 'string' && BLOCKED_GLOBAL_ACCESS_PATTERN.test(sourceCode);

  if (
    name === 'EvalError' ||
    code === 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING' ||
    /code generation from strings disallowed/i.test(message) ||
    /dynamic import is forbidden/i.test(message) ||
    /cannot read properties of undefined.*'(?:env|constructor|fs|readFileSync|exit|mainModule|from|alloc)'/i.test(
      message,
    ) ||
    /\b(?:process|require|fetch|Buffer|globalThis|fs|http|net|child_process|eval|Function)\b.*(?:not defined|not a function|cannot read|undefined)/i.test(
      message,
    ) ||
    (referencesBlockedGlobal &&
      (name === 'TypeError' || name === 'ReferenceError') &&
      /cannot read properties of undefined|is not a function|is not defined/i.test(message))
  ) {
    return new VmSandboxFailure(
      'SANDBOX_SECURITY_VIOLATION',
      `Blocked forbidden sandbox operation: ${message}`,
    );
  }

  return new VmSandboxFailure(
    'SANDBOX_EXECUTION_ERROR',
    `Sandboxed script failed: ${message}`,
  );
}

function compileUserScript(code: string): vm.Script {
  const scriptOptions = {
    filename: 'strategy-sandbox.vm.js',
    importModuleDynamically: () => {
      throw new Error('Dynamic import is forbidden in strategy sandbox.');
    },
  } as unknown as vm.ScriptOptions;

  // Try compiling as an expression first (e.g. "bar.close > prevBar.close"),
  // falling back to a statement block (e.g. "let s = 0; ...; return s;").
  const expressionWrapped = `(function (bar, prevBar, history, barIndex, params, indicators) {\n'use strict';\nreturn (\n${code}\n);\n})(bar, prevBar, history, barIndex, params, indicators);`;
  try {
    return new vm.Script(expressionWrapped, scriptOptions);
  } catch (exprErr) {
    if (exprErr instanceof SyntaxError) {
      const statementWrapped = `(function (bar, prevBar, history, barIndex, params, indicators) {\n'use strict';\n${code}\n})(bar, prevBar, history, barIndex, params, indicators);`;
      return new vm.Script(statementWrapped, scriptOptions);
    }
    throw exprErr;
  }
}

/**
 * Evaluates a custom strategy expression or script inside a locked-down `node:vm` context:
 * - Null-prototype global (`Object.create(null)`)
 * - `codeGeneration: { strings: false, wasm: false }` (blocks `Function`, `eval`, `.constructor.constructor(...)`)
 * - `microtaskMode: 'afterEvaluate'` (prevents microtask-queue timeout escape)
 * - ZERO host-realm object prototypes injected (snapshot parsed & deep-frozen inside VM realm)
 * - ZERO exposure to `process`, `require`, `fs`, `fetch`, `http`, `net`, `child_process`, `Buffer`, `globalThis`
 * - Strict V8 execution timeout (`vmTimeoutMs`, default 1000ms)
 */
export function evaluateInLockedVm(
  code: string,
  snapshot: VmEvaluationSnapshot,
  vmTimeoutMs = WORKER_DEFAULT_VM_TIMEOUT_MS,
): unknown {
  if (typeof code !== 'string' || !code.trim()) {
    throw new VmSandboxFailure('SANDBOX_EXECUTION_ERROR', 'Custom expression/script cannot be empty.');
  }
  if (Buffer.byteLength(code, 'utf8') > WORKER_MAX_CUSTOM_CODE_BYTES) {
    throw new VmSandboxFailure(
      'SANDBOX_PAYLOAD_TOO_LARGE',
      `Custom expression exceeds maximum size of ${WORKER_MAX_CUSTOM_CODE_BYTES} bytes.`,
    );
  }
  if (code.includes('\0')) {
    throw new VmSandboxFailure(
      'SANDBOX_SECURITY_VIOLATION',
      'Custom expression contains forbidden null byte.',
    );
  }
  if (FORBIDDEN_CODE_SYNTAX_PATTERN.test(code)) {
    throw new VmSandboxFailure(
      'SANDBOX_SECURITY_VIOLATION',
      'Dynamic import() is forbidden inside strategy sandbox.',
    );
  }

  const safeTimeout = Math.max(50, Math.min(10_000, Math.floor(vmTimeoutMs)));

  try {
    const sandboxGlobal = Object.create(null) as Record<string, unknown>;
    const context = vm.createContext(sandboxGlobal, {
      name: 'tv-ultra-strategy-vm',
      codeGeneration: {
        strings: false,
        wasm: false,
      },
      microtaskMode: 'afterEvaluate',
    });

    const vmBridge = vm.runInContext(VM_BOOTSTRAP_SOURCE, context, {
      timeout: Math.min(500, safeTimeout),
      breakOnSigint: true,
    }) as {
      inject: (rawJson: string) => unknown;
      serializeResult: (val: unknown) => string;
    };

    // Pass ONLY a primitive JSON string across the realm boundary so zero host prototypes leak into the VM
    vmBridge.inject(JSON.stringify(snapshot));

    const script = compileUserScript(code);
    const rawResult = script.runInContext(context, {
      timeout: safeTimeout,
      breakOnSigint: true,
    });

    const serialized = vmBridge.serializeResult(rawResult);
    if (serialized.length > MAX_RETURN_JSON_BYTES) {
      throw new VmSandboxFailure(
        'SANDBOX_MEMORY_LIMIT',
        `Sandboxed script return payload exceeded ${MAX_RETURN_JSON_BYTES} bytes.`,
      );
    }
    return JSON.parse(serialized) as unknown;
  } catch (err) {
    throw classifyVmError(err, code);
  }
}

// ============================================================================
// Worker Task Execution
// ============================================================================

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function buildZeroLookaheadSnapshot(
  bars: OHLCVBar[] | undefined,
  requestedIndex: number | undefined,
  params?: Record<string, number | string | boolean | null>,
): VmEvaluationSnapshot {
  if (!Array.isArray(bars) || bars.length === 0) {
    return {
      bar: null,
      prevBar: null,
      history: [],
      barIndex: 0,
      params: params ?? {},
      indicators: {},
    };
  }
  const idx = Math.max(
    0,
    Math.min(bars.length - 1, requestedIndex ?? bars.length - 1),
  );
  const start = Math.max(0, idx - MAX_VM_HISTORY_WINDOW + 1);
  // Strictly slice ONLY closed bars up to idx (zero future bars ever enter the VM!)
  const history = bars.slice(start, idx + 1);
  return {
    bar: bars[idx] ?? null,
    prevBar: idx > 0 ? (bars[idx - 1] ?? null) : null,
    history,
    barIndex: idx,
    params: params ?? {},
    indicators: {},
  };
}

function executeBoundedCustomSweep(
  bars: OHLCVBar[],
  spec: StrategyRuleSpec,
  metric: SweepMetric,
  stopLossCandidates: number[],
  takeProfitCandidates: number[],
  maxCombinations: number,
): { sweep: StrategySweepResponse; combinationsEvaluated: number } {
  const startedAt = Date.now();
  const slList = Array.from(
    new Set(stopLossCandidates.filter((v) => Number.isFinite(v) && v > 0).map(round2)),
  );
  const tpList = Array.from(
    new Set(takeProfitCandidates.filter((v) => Number.isFinite(v) && v > 0).map(round2)),
  );
  const totalCombinations = slList.length * tpList.length;
  if (totalCombinations === 0) {
    throw new VmSandboxFailure(
      'SANDBOX_EXECUTION_ERROR',
      'Sweep candidate grids must contain at least one positive Stop-Loss and Take-Profit value.',
    );
  }
  if (totalCombinations > maxCombinations) {
    throw new VmSandboxFailure(
      'SANDBOX_PAYLOAD_TOO_LARGE',
      `Parameter sweep grid (${totalCombinations} combinations) exceeds maximum allowed cap of ${maxCombinations}.`,
    );
  }

  const firstInd = spec.entryLong?.conditions.find((c) => c.left.kind === 'indicator');
  const basePeriod =
    firstInd && firstInd.left.kind === 'indicator' ? firstInd.left.period : undefined;

  const results: StrategySweepItem[] = [];
  for (const sl of slList) {
    for (const tp of tpList) {
      const cloned: StrategyRuleSpec = {
        ...spec,
        risk: {
          ...spec.risk,
          stopLossPct: sl,
          takeProfitPct: tp,
        },
      };
      const rep = runStrategyBacktest(bars, cloned, { includeStress: false });
      results.push({
        label: `SL ${sl}% / TP ${tp}%${basePeriod ? ` (P=${basePeriod})` : ''}`,
        params: {
          stopLossPct: sl,
          takeProfitPct: tp,
          ...(basePeriod ? { period: basePeriod } : {}),
        },
        netProfitPercent: rep.all.netProfitPercent,
        profitFactor: rep.all.profitFactor,
        maxDrawdownPercent: rep.maxDrawdownPercent,
        sharpeRatio: rep.sharpeRatio,
        totalTrades: rep.all.totalTrades,
        winRatePercent: rep.all.percentProfitable,
      });
    }
  }

  results.sort((a, b) => {
    if (metric === 'maxDrawdownPercent') {
      return a.maxDrawdownPercent - b.maxDrawdownPercent;
    }
    return b[metric] - a[metric];
  });

  return {
    sweep: {
      ok: true,
      metric,
      results: results.slice(0, 16),
      best: results[0],
      durationMs: Date.now() - startedAt,
    },
    combinationsEvaluated: totalCombinations,
  };
}

export function executeSandboxTask(task: SandboxWorkerTask): SandboxWorkerResponse {
  const startedAt = Date.now();

  try {
    if (task.kind === 'eval_expression') {
      const audit = auditZeroLookahead({
        customCode: task.code,
        bars: task.bars,
        requireEntryRules: false,
        requirePositiveStopLoss: false,
      });
      if (!audit.passed) {
        return {
          ok: false,
          code: 'ZERO_LOOKAHEAD_VIOLATION',
          message: `Zero-lookahead audit blocked execution: ${audit.criticalIssues.map((i) => i.explanation).join(' | ')}`,
          auditIssues: audit.issues,
        };
      }

      const snapshot = buildZeroLookaheadSnapshot(task.bars, task.barIndex, task.params);
      const value = evaluateInLockedVm(
        task.code,
        snapshot,
        task.vmTimeoutMs ?? WORKER_DEFAULT_VM_TIMEOUT_MS,
      );

      return {
        ok: true,
        kind: 'eval_expression',
        value,
        durationMs: Date.now() - startedAt,
      };
    }

    if (task.kind === 'backtest') {
      // ALWAYS run auditZeroLookahead FIRST inside the worker!
      const audit = auditZeroLookahead({
        spec: task.spec,
        description: task.descriptionForAudit,
        customCode: task.customExpression,
        bars: task.bars,
        requireEntryRules: true,
        requirePositiveStopLoss: true,
      });
      if (!audit.passed) {
        return {
          ok: false,
          code: 'ZERO_LOOKAHEAD_VIOLATION',
          message: `Strict Rule Audit blocked execution: ${audit.criticalIssues.map((i) => i.explanation).join(' | ')}`,
          auditIssues: audit.issues,
        };
      }

      // If an optional custom expression was provided, validate & execute it in the locked-down VM
      if (task.customExpression && task.customExpression.trim().length > 0) {
        const snapshot = buildZeroLookaheadSnapshot(task.bars, task.bars.length - 1);
        evaluateInLockedVm(
          task.customExpression,
          snapshot,
          task.vmTimeoutMs ?? WORKER_DEFAULT_VM_TIMEOUT_MS,
        );
      }

      const report = runStrategyBacktest(task.bars, task.spec, {
        includeStress: task.includeStress,
      });

      return {
        ok: true,
        kind: 'backtest',
        report,
        auditIssues: audit.issues,
        zeroLookaheadPassed: true,
        durationMs: Date.now() - startedAt,
      };
    }

    if (task.kind === 'sweep') {
      // ALWAYS run auditZeroLookahead FIRST inside the worker!
      const audit = auditZeroLookahead({
        spec: task.spec,
        description: task.descriptionForAudit,
        bars: task.bars,
        requireEntryRules: true,
        requirePositiveStopLoss: true,
      });
      if (!audit.passed) {
        return {
          ok: false,
          code: 'ZERO_LOOKAHEAD_VIOLATION',
          message: `Strict Rule Audit blocked sweep: ${audit.criticalIssues.map((i) => i.explanation).join(' | ')}`,
          auditIssues: audit.issues,
        };
      }

      const metric: SweepMetric = task.metric ?? 'sharpeRatio';
      const maxCombos = Math.max(
        1,
        Math.min(WORKER_MAX_SWEEP_COMBINATIONS, task.maxCombinations ?? WORKER_MAX_SWEEP_COMBINATIONS),
      );

      if (
        Array.isArray(task.stopLossCandidates) &&
        Array.isArray(task.takeProfitCandidates)
      ) {
        const { sweep, combinationsEvaluated } = executeBoundedCustomSweep(
          task.bars,
          task.spec,
          metric,
          task.stopLossCandidates,
          task.takeProfitCandidates,
          maxCombos,
        );
        return {
          ok: true,
          kind: 'sweep',
          sweep,
          auditIssues: audit.issues,
          zeroLookaheadPassed: true,
          combinationsEvaluated,
          durationMs: Date.now() - startedAt,
        };
      }

      const sweep = runParameterSweep(task.bars, task.spec, metric);
      return {
        ok: true,
        kind: 'sweep',
        sweep,
        auditIssues: audit.issues,
        zeroLookaheadPassed: true,
        combinationsEvaluated: sweep.results.length,
        durationMs: Date.now() - startedAt,
      };
    }

    return {
      ok: false,
      code: 'SANDBOX_EXECUTION_ERROR',
      message: 'Unsupported sandbox worker task kind.',
    };
  } catch (err) {
    const failure = classifyVmError(err);
    return {
      ok: false,
      code: failure.code,
      message: failure.message,
    };
  }
}

// ============================================================================
// Worker Thread Entrypoint (Only active when spawned via worker_threads)
// ============================================================================

if (!isMainThread && parentPort) {
  const response = executeSandboxTask(workerData as SandboxWorkerTask);
  parentPort.postMessage(response);
}
