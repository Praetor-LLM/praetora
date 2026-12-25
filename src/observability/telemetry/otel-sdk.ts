import { randomUUID } from 'node:crypto';
import { observeRuntime } from './runtime.js';
import { platformMetrics, TRACER_NAME } from './telemetry.js';
import { metrics } from '@opentelemetry/api';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { BatchSpanProcessor, NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { type AppConfig } from '../../config/index.js';

export interface TelemetryHandle {
  shutdown(): Promise<void>;
}

const NOOP: TelemetryHandle = { shutdown: () => Promise.resolve() };

// Starts the OpenTelemetry SDK with OTLP/HTTP exporters when OTEL_EXPORTER_OTLP_ENDPOINT is set
// (ADR 0008: backend-agnostic). No auto-instrumentation: HTTP/DB auto-instrumentation records
// URLs, headers and statements, so spans are created explicitly with allowlisted attributes.
export function startTelemetry(config: AppConfig): TelemetryHandle {
  const otel = config.telemetry;
  if (otel.endpoint === undefined) return NOOP;
  const headers = parseHeaders(otel.headers?.reveal());
  const resource = resourceFromAttributes({
    'service.instance.id': randomUUID(),
    'service.name': otel.serviceName,
    'deployment.environment.name': config.platformEnvironment,
  });
  const traceExporter = new OTLPTraceExporter({ url: `${otel.endpoint}/v1/traces`, headers });
  const metricExporter = new OTLPMetricExporter({ url: `${otel.endpoint}/v1/metrics`, headers });
  // ExportResultCode.SUCCESS is zero. Count failed batches locally. Export errors may contain endpoint details or headers.
  const traces = traceExporter.export.bind(traceExporter);
  traceExporter.export = (batch, done) =>
    traces(batch, (result) => {
      if (result.code) platformMetrics.exportFailure('traces');
      done(result);
    });
  const measurements = metricExporter.export.bind(metricExporter);
  metricExporter.export = (batch, done) =>
    measurements(batch, (result) => {
      if (result.code) platformMetrics.exportFailure('metrics');
      done(result);
    });
  const tracerProvider = new NodeTracerProvider({
    resource,
    spanProcessors: [new BatchSpanProcessor(traceExporter)],
  });
  tracerProvider.register();
  const meterProvider = new MeterProvider({
    resource,
    readers: [
      new PeriodicExportingMetricReader({
        exporter: metricExporter,
        exportIntervalMillis: otel.metricIntervalMs,
      }),
    ],
  });
  metrics.setGlobalMeterProvider(meterProvider);
  const stopRuntime = observeRuntime(meterProvider.getMeter(TRACER_NAME));
  return {
    async shutdown() {
      stopRuntime();
      await Promise.allSettled([tracerProvider.shutdown(), meterProvider.shutdown()]);
    },
  };
}

// OTEL_EXPORTER_OTLP_HEADERS format: "key=value,key2=value2" (values may be URL-encoded).
export function parseHeaders(raw: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const pair of (raw ?? '').split(',')) {
    const index = pair.indexOf('=');
    if (index <= 0) continue;
    headers[pair.slice(0, index).trim()] = decodeURIComponent(pair.slice(index + 1).trim());
  }
  return headers;
}
