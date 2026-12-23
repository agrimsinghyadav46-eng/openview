/**
 * OpenTelemetry tracing hooks. No-ops unless `OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_TRACING_ENABLED=true`)
 * is set AND an application registers a tracer with `setTracer()`. No OTel dependency is required.
 * Span attributes must never carry secrets or user data.
 */

export interface SpanLike {
  setAttribute(key: string, value: string | number | boolean): void;
  recordException(err: unknown): void;
  end(): void;
}

export interface TracerLike {
  startSpan(name: string, attributes?: Record<string, string | number | boolean>): SpanLike;
}

const NOOP_SPAN: SpanLike = {
  setAttribute() {},
  recordException() {},
  end() {},
};

let tracer: TracerLike | null = null;

export function isTracingConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    Boolean(env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()) ||
    env.OTEL_TRACING_ENABLED?.trim().toLowerCase() === 'true'
  );
}

/** Register a tracer (e.g. an adapter around @opentelemetry/api). Ignored unless tracing is configured. */
export function setTracer(next: TracerLike | null): void {
  tracer = next && isTracingConfigured() ? next : null;
}

export function startSpan(name: string, attributes?: Record<string, string | number | boolean>): SpanLike {
  if (!tracer) return NOOP_SPAN;
  try {
    return tracer.startSpan(name, attributes);
  } catch {
    return NOOP_SPAN;
  }
}

/** Runs fn inside a span; errors are recorded and rethrown. */
export async function withSpan<T>(
  name: string,
  fn: (span: SpanLike) => Promise<T>,
  attributes?: Record<string, string | number | boolean>,
): Promise<T> {
  const span = startSpan(name, attributes);
  try {
    return await fn(span);
  } catch (err) {
    span.recordException(err);
    throw err;
  } finally {
    span.end();
  }
}
