import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';

/**
 * Minimal dependency-free Prometheus registry (text exposition format 0.0.4).
 * Labels must be low-cardinality constants (route templates, provider ids, status classes).
 * NEVER pass user ids, emails, tokens, symbols typed by users or error messages as label values.
 */

type Labels = Record<string, string>;

const LABEL_VALUE_MAX = 64;

function sanitizeLabelValue(v: string): string {
  return String(v).replace(/[^A-Za-z0-9_.:/\-{}]/g, '_').slice(0, LABEL_VALUE_MAX);
}

function labelKey(labelNames: readonly string[], labels: Labels | undefined): string {
  if (labelNames.length === 0) return '';
  return labelNames.map((n) => `${n}="${sanitizeLabelValue(labels?.[n] ?? '')}"`).join(',');
}

function fmt(n: number): string {
  if (Number.isNaN(n)) return 'NaN';
  if (!Number.isFinite(n)) return n > 0 ? '+Inf' : '-Inf';
  return String(n);
}

function braces(key: string, extra?: string): string {
  const parts = [key, extra].filter(Boolean).join(',');
  return parts ? `{${parts}}` : '';
}

interface Metric {
  readonly name: string;
  render(): string[];
  reset(): void;
}

abstract class Base implements Metric {
  constructor(
    readonly name: string,
    protected readonly help: string,
    protected readonly type: string,
    protected readonly labelNames: readonly string[],
  ) {}
  protected header(): string[] {
    return [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} ${this.type}`];
  }
  abstract render(): string[];
  abstract reset(): void;
}

export class Counter extends Base {
  private readonly values = new Map<string, number>();
  constructor(name: string, help: string, labelNames: readonly string[] = []) {
    super(name, help, 'counter', labelNames);
  }
  inc(labels?: Labels, by = 1): void {
    const k = labelKey(this.labelNames, labels);
    this.values.set(k, (this.values.get(k) ?? 0) + by);
  }
  get(labels?: Labels): number {
    return this.values.get(labelKey(this.labelNames, labels)) ?? 0;
  }
  render(): string[] {
    const out = this.header();
    if (this.values.size === 0 && this.labelNames.length === 0) out.push(`${this.name} 0`);
    for (const [k, v] of this.values) out.push(`${this.name}${braces(k)} ${fmt(v)}`);
    return out;
  }
  reset(): void {
    this.values.clear();
  }
}

export class Gauge extends Base {
  private readonly values = new Map<string, number>();
  private collector: (() => Array<{ labels?: Labels; value: number }> | number) | null = null;
  constructor(name: string, help: string, labelNames: readonly string[] = []) {
    super(name, help, 'gauge', labelNames);
  }
  set(value: number, labels?: Labels): void {
    this.values.set(labelKey(this.labelNames, labels), value);
  }
  inc(labels?: Labels, by = 1): void {
    const k = labelKey(this.labelNames, labels);
    this.values.set(k, (this.values.get(k) ?? 0) + by);
  }
  dec(labels?: Labels, by = 1): void {
    this.inc(labels, -by);
  }
  get(labels?: Labels): number {
    return this.values.get(labelKey(this.labelNames, labels)) ?? 0;
  }
  /** Value computed at scrape time. */
  collect(fn: () => Array<{ labels?: Labels; value: number }> | number): void {
    this.collector = fn;
  }
  render(): string[] {
    const out = this.header();
    let entries: Array<[string, number]> = [...this.values];
    if (this.collector) {
      try {
        const res = this.collector();
        entries = Array.isArray(res)
          ? res.map((r) => [labelKey(this.labelNames, r.labels), r.value] as [string, number])
          : [['', res]];
      } catch {
        entries = [];
      }
    }
    for (const [k, v] of entries) out.push(`${this.name}${braces(k)} ${fmt(v)}`);
    return out;
  }
  reset(): void {
    this.values.clear();
  }
}

interface HistState {
  counts: number[];
  sum: number;
  count: number;
}

export class Histogram extends Base {
  private readonly series = new Map<string, HistState>();
  constructor(
    name: string,
    help: string,
    labelNames: readonly string[],
    private readonly buckets: readonly number[],
  ) {
    super(name, help, 'histogram', labelNames);
  }
  observe(value: number, labels?: Labels): void {
    if (!Number.isFinite(value)) return;
    const k = labelKey(this.labelNames, labels);
    let s = this.series.get(k);
    if (!s) {
      s = { counts: new Array(this.buckets.length).fill(0), sum: 0, count: 0 };
      this.series.set(k, s);
    }
    for (let i = 0; i < this.buckets.length; i += 1) {
      if (value <= this.buckets[i]) s.counts[i] += 1;
    }
    s.sum += value;
    s.count += 1;
  }
  getCount(labels?: Labels): number {
    return this.series.get(labelKey(this.labelNames, labels))?.count ?? 0;
  }
  render(): string[] {
    const out = this.header();
    for (const [k, s] of this.series) {
      this.buckets.forEach((b, i) => out.push(`${this.name}_bucket${braces(k, `le="${b}"`)} ${s.counts[i]}`));
      out.push(`${this.name}_bucket${braces(k, 'le="+Inf"')} ${s.count}`);
      out.push(`${this.name}_sum${braces(k)} ${fmt(s.sum)}`);
      out.push(`${this.name}_count${braces(k)} ${s.count}`);
    }
    return out;
  }
  reset(): void {
    this.series.clear();
  }
}

export class MetricsRegistry {
  private readonly metrics: Metric[] = [];
  register<T extends Metric>(m: T): T {
    this.metrics.push(m);
    return m;
  }
  render(): string {
    return `${this.metrics.flatMap((m) => m.render()).join('\n')}\n`;
  }
  reset(): void {
    for (const m of this.metrics) m.reset();
  }
}

export const registry = new MetricsRegistry();

const SECONDS_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];

// ---- Process ----
export const processCpuSeconds = registry.register(
  new Gauge('tv_process_cpu_seconds_total', 'Total user+system CPU time of the process in seconds.'),
);
processCpuSeconds.collect(() => {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1e6;
});
export const processResidentMemory = registry.register(
  new Gauge('tv_process_resident_memory_bytes', 'Resident set size in bytes.'),
);
processResidentMemory.collect(() => process.memoryUsage().rss);

let loopHistogram: IntervalHistogram | null = null;
export const eventLoopLag = registry.register(
  new Gauge('tv_event_loop_lag_seconds', 'Event loop delay (since last scrape) in seconds.', ['quantile']),
);
eventLoopLag.collect(() => {
  if (!loopHistogram) {
    loopHistogram = monitorEventLoopDelay({ resolution: 10 });
    loopHistogram.enable();
    (loopHistogram as unknown as { unref?: () => void }).unref?.();
    return [];
  }
  const h = loopHistogram;
  const out = [
    { labels: { quantile: 'mean' }, value: Number.isFinite(h.mean) ? h.mean / 1e9 : 0 },
    { labels: { quantile: '0.99' }, value: h.percentile(99) / 1e9 },
    { labels: { quantile: 'max' }, value: h.max / 1e9 },
  ];
  h.reset();
  return out;
});

// ---- HTTP ----
export const httpRequestDuration = registry.register(
  new Histogram(
    'tv_http_request_duration_seconds',
    'HTTP request latency by method, route template and status.',
    ['method', 'route', 'status'],
    SECONDS_BUCKETS,
  ),
);
export const sseConnections = registry.register(
  new Gauge('tv_sse_connections_active', 'Currently open server-sent-event connections.', ['stream']),
);

// ---- Market feeds ----
export const wsReconnects = registry.register(
  new Counter('tv_feed_reconnects_total', 'Feed provider reconnect transitions (dropped -> live).', ['provider']),
);
export const feedProviderUp = registry.register(
  new Gauge('tv_feed_provider_status', '1 when the provider status is live, else 0.', ['provider']),
);
export const circuitBreakerState = registry.register(
  new Gauge(
    'tv_feed_circuit_breaker_state',
    'Provider circuit breaker state: 0=closed, 1=half_open, 2=open.',
    ['provider'],
  ),
);

// ---- Orders ----
export const ordersTotal = registry.register(
  new Counter('tv_orders_total', 'Order lifecycle counters.', ['outcome']),
);

// ---- Alerts ----
export const alertDeliverySeconds = registry.register(
  new Histogram(
    'tv_alert_delivery_duration_seconds',
    'Time from alert trigger evaluation to completed channel delivery.',
    ['status'],
    SECONDS_BUCKETS,
  ),
);

// ---- Sandbox ----
export const sandboxExecutionSeconds = registry.register(
  new Histogram(
    'tv_sandbox_execution_duration_seconds',
    'Sandbox worker execution wall time.',
    ['kind', 'outcome'],
    SECONDS_BUCKETS,
  ),
);

// ---- AI ----
export const aiTokens = registry.register(
  new Counter('tv_ai_tokens_total', 'AI tokens consumed.', ['model', 'direction']),
);
export const aiFailovers = registry.register(
  new Counter('tv_ai_failovers_total', 'AI model failovers from primary to fallback.', ['from', 'to']),
);

const CIRCUIT_VALUE: Record<string, number> = { closed: 0, half_open: 1, open: 2 };

/** Records a provider health transition (called from the feed hub). */
export function recordProviderHealth(
  provider: string,
  status: string,
  circuitState: string | undefined,
): void {
  feedProviderUp.set(status === 'live' ? 1 : 0, { provider });
  if (circuitState) circuitBreakerState.set(CIRCUIT_VALUE[circuitState] ?? 0, { provider });
}

export function renderMetrics(): string {
  return registry.render();
}

/** Records an order status transition from the audit trail (null -> pending = submitted). */
export function recordOrderTransition(from: string | null, to: string): void {
  if (to === 'pending' && from === null) ordersTotal.inc({ outcome: 'submitted' });
  else if (to !== from && (to === 'filled' || to === 'rejected')) ordersTotal.inc({ outcome: to });
}

export function startTimer(): () => number {
  const t0 = process.hrtime.bigint();
  return () => Number(process.hrtime.bigint() - t0) / 1e9;
}
