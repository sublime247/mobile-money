# ingest-go

Minimal callback ingestion service for mobile-money. It accepts provider webhook payloads, validates them, deduplicates by `(provider, reference)`, and forwards accepted events to Redis Streams and/or NATS JetStream.

## Endpoints

- `POST /ingest` - validate and enqueue a callback event. Returns `202` with `{"status":"accepted"}` on first delivery, or `200` with `{"status":"duplicate"}` when the same `(provider, reference)` was already seen inside the dedup TTL window.
- `GET /health` - dependency health (Redis/NATS when enabled).
- `GET /healthz` - liveness probe (no dependency calls).
- `GET /readyz` - readiness probe (Redis/NATS checked within a shared deadline).
- `GET /metrics` - Prometheus metrics.

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3002` | HTTP listen port. |
| `REDIS_URL` | `redis://localhost:6379` | Redis connection URL. |
| `REDIS_ENABLED` | `true` | Enable Redis Streams publish + dedup cache. |
| `REDIS_STREAM` | `callbacks` | Redis stream key. |
| `NATS_URL` | `nats://localhost:4222` | NATS connection URL. |
| `NATS_ENABLED` | `false` | Enable NATS JetStream publish. |
| `NATS_SUBJECT` | `callbacks.ingest` | NATS subject. |
| `SHUTDOWN_TIMEOUT_SECONDS` | `15` | Max time to drain in-flight HTTP requests and close Redis/NATS on SIGINT/SIGTERM. |
| `INGEST_DEDUP_TTL_SECONDS` | `86400` | TTL for the `(provider, reference)` dedup key. |
| `REDIS_FAIL_OPEN` | `false` | When `true`, accept events if Redis dedup check is unavailable (fail open). When `false`, return `500` on dedup Redis errors (fail closed). |
| `NATS_CONNECT_RETRIES` | `10` | Number of NATS connection attempts. |
| `NATS_CONNECT_RETRY_WAIT_MS` | `2000` | Delay between NATS connection attempts. |
| `SENTRY_DSN` | empty | Optional Sentry DSN. |

## Graceful shutdown

On `SIGINT`/`SIGTERM` the service stops accepting new connections, waits up to `SHUTDOWN_TIMEOUT_SECONDS` for in-flight handlers to finish, then closes NATS and Redis before exiting.

## Observability

Logs are structured JSON (slog) and include `requestId` on request logs. The service also propagates/returns `X-Request-ID` and records `ingest_duplicates_skipped_total{provider}` for dedup skips.
