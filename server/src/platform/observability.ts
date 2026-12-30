import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

export interface ObservabilityStatus {
  sentryConfigured: boolean;
  otelConfigured: boolean;
}

export function getObservabilityStatus(): ObservabilityStatus {
  return {
    sentryConfigured: Boolean((process.env.SENTRY_DSN || '').trim()),
    otelConfigured: Boolean((process.env.OTEL_EXPORTER_OTLP_ENDPOINT || '').trim()),
  };
}

/**
 * Lightweight W3C TraceContext / OpenTelemetry middleware injecting X-Trace-Id
 * and recording structured duration telemetry (exports to OTLP endpoint when configured).
 */
export function telemetryMiddleware(req: Request, res: Response, next: NextFunction) {
  const incomingTrace = typeof req.headers.traceparent === 'string' ? req.headers.traceparent : '';
  const traceId = incomingTrace.split('-')[1] || crypto.randomBytes(16).toString('hex');
  const startNs = process.hrtime.bigint();
  res.setHeader('X-Trace-Id', traceId);

  res.on('finish', () => {
    const otlp = (process.env.OTEL_EXPORTER_OTLP_ENDPOINT || '').trim();
    if (otlp && process.env.NODE_ENV !== 'test') {
      const durationMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
      void fetch(`${otlp.replace(/\/$/, '')}/v1/traces`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          resourceSpans: [{
            scopeSpans: [{
              spans: [{
                traceId,
                name: `${req.method} ${req.path}`,
                attributes: [
                  { key: 'http.status_code', value: { intValue: res.statusCode } },
                  { key: 'http.duration_ms', value: { doubleValue: durationMs } },
                ],
              }],
            }],
          }],
        }),
      }).catch(() => undefined);
    }
  });
  next();
}

export function captureExceptionSentry(err: unknown, context?: Record<string, unknown>) {
  const dsn = (process.env.SENTRY_DSN || '').trim();
  if (!dsn) return;
  try {
    const parsed = new URL(dsn);
    const projectId = parsed.pathname.replace(/^\//, '');
    const key = parsed.username;
    const envelopeUrl = `${parsed.protocol}//${parsed.host}/api/${projectId}/store/`;
    void fetch(envelopeUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Sentry-Auth': `Sentry sentry_version=7, sentry_key=${key}`,
      },
      body: JSON.stringify({
        event_id: crypto.randomBytes(16).toString('hex'),
        timestamp: new Date().toISOString(),
        level: 'error',
        exception: {
          values: [{ type: err instanceof Error ? err.name : 'Error', value: err instanceof Error ? err.message : String(err) }],
        },
        extra: context || {},
      }),
    }).catch(() => undefined);
  } catch {
    // Ignore malformed DSN cleanly
  }
}
