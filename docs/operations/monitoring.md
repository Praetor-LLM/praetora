# Connect optional monitoring

Praetor runs with no monitoring service. Leave `OTEL_EXPORTER_OTLP_ENDPOINT`
unset for JSON logs on stdout, health checks, usage reports and audit history.
Set it when you want to export metrics and traces. No paid account is required.

## Connect a separate stack

1. On your monitoring host, enable an OpenTelemetry Collector **OTLP/HTTP**
   receiver for metrics and traces. Keep it private. A self-hosted setup can
   expose the Collector's Prometheus exporter to Prometheus, forward traces
   to Tempo and show both in Grafana OSS. Collect stdout separately for Loki
   if you want searchable logs.
2. Set the following environment variables on the API, worker and any separate
   data plane. Use a reachable Collector base URL. Praetor appends
   `/v1/metrics` and `/v1/traces`. Use distinct service names per process role.

```dotenv
OTEL_EXPORTER_OTLP_ENDPOINT=https://collector.example.org
OTEL_SERVICE_NAME=praetor-api
OTEL_METRIC_EXPORT_INTERVAL_MS=60000
```

3. If the receiver requires authentication, inject `OTEL_EXPORTER_OTLP_HEADERS`
   from a secret store in `key=value` format. Use TLS across hosts. Restart
   the processes after changing settings.
4. Request `GET /health/ready`, then run a test invocation. Within two export
   intervals, check for `http.request.duration`, `ai.requests` and an
   `ai.request` trace. Prometheus may replace dots with underscores and add
   unit suffixes. If data is missing, check receiver access, both Collector
   pipelines and the service name.

## What to watch

| Question               | Start here                                                                                                         |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Is the API available?  | Probe `/health/ready` independently and track HTTP 5xx responses.                                                  |
| Why is inference slow? | Compare `data_plane.overhead` and `data_plane.stage.duration` with `db.client.duration` and `ai.attempt.duration`. |
| Did streams finish?    | Watch `ai.stream.first_text` and `ai.stream.ends`. A stream can fail after HTTP 200.                               |
| Are we falling behind? | Check `db.pool` waiters, `usage.queue.oldest_age` and `jobs.queue.oldest_age`.                                     |

Alert on missing telemetry as well as errors. Restrict access to traces and logs,
which can contain correlation and tenant IDs. Keep customer content and credentials
out of monitoring. Use the console for tenant-specific usage.

[Metric reference](../observability.md) · [Alerts](slos-and-alerts.md) · [Load test results](../guides/performance.md)
